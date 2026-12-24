/**
 * The claim and the release of a thread. Each of them locks the row of the thread first, and only then reads the
 * inbox. Under READ COMMITTED, a statement that reads the inbox in a subquery of its update sees the snapshot of its
 * start, thus a claim between that start and the row lock could leave an item on a free thread. With the lock first,
 * the read sees each item that committed before the lock, and no item stays `new` on a free thread with no turn.
 */

import { createHash } from "node:crypto";

import { okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { signalThreads } from "./thread-events.js";

/** The outcome of a claim of a person: the thread is the turn's, a turn that still runs holds it, or no live thread exists. */
export type ThreadClaim =
    | { readonly kind: "claimed"; readonly turnId: string }
    | { readonly kind: "held"; readonly turnId: string }
    | { readonly kind: "no_thread" };

/**
 * The outcome of a claim of a wake item. `idle`: no new wake item. `capped`: the thread used its wake turns of the
 * hour. `no_credential`: the host gives no credential for the thread, thus the thread waits for a person.
 */
export type WakeClaim =
    | { readonly kind: "claimed"; readonly turnId: string; readonly itemId: string }
    | Exclude<ThreadClaim, { readonly kind: "claimed" }>
    | { readonly kind: "idle" }
    | { readonly kind: "capped" }
    | { readonly kind: "no_credential" };

export type ReleaseOutcome = "released" | "items_waiting";

/** The cap of wake turns for each thread for each hour, when the host sets none. */
export const DEFAULT_WAKE_CAP_PER_HOUR = 20;

/**
 * The id of the wake turn that an item starts. A second claim for the same item thus starts no second turn. A host names
 * the item of a message, and a sub-agent has the id `<turn>-<call>`. Thus the item id goes in as a hash: with its text,
 * two turns could give one id to their sub-agents.
 */
export function wakeTurnIdOf(itemId: string): string {
    return `notify-${createHash("sha256").update(itemId).digest("hex")}`;
}

/**
 * Keep the item of a wake turn whose workflow already ended, as an item that wakes nothing, and mark that the thread
 * waits for a person. A start with the id of an ended workflow runs nothing, thus the item would claim the thread again
 * and again for no turn. The next turn of a person takes it.
 */
export function holdWakeItem(pool: Connectable, threadId: string, itemId: string): ResultAsync<void, DbError> {
    return withTransaction(pool, "inbox.holdWakeItem", (client) =>
        tryMutation("inbox.holdWakeItem.item", () =>
            client.query("UPDATE cortex_inbox_items SET wake = false WHERE item_id = $1 AND thread_id = $2 AND state = 'new' AND wake", [itemId, threadId]),
        ).andThen((held) => ((held.rowCount ?? 0) > 0 ? markWaitsForPerson(client, threadId) : okAsync(undefined))),
    );
}

/**
 * Keep each new item of a thread that wakes as an item that wakes nothing, and mark that the thread waits for a person.
 * A turn that the host refused must not start again for the next item of the same thread. A turn that no longer holds
 * the thread changes nothing, because the items can belong to the turn that holds it now.
 */
export function holdWakeItems(pool: Connectable, threadId: string, turnId: string): ResultAsync<void, DbError> {
    return withTransaction(pool, "inbox.holdWakeItems", (client) =>
        lockHolder(client, threadId, () => Promise.resolve(true)).andThen((holder) => {
            if (holder.kind !== "held" || holder.turnId !== turnId) return okAsync(undefined);
            return tryMutation("inbox.holdWakeItems.items", () =>
                client.query("UPDATE cortex_inbox_items SET wake = false WHERE thread_id = $1 AND state = 'new' AND wake", [threadId]),
            ).andThen(() => markWaitsForPerson(client, threadId));
        }),
    );
}

/** The threads with a new item that wakes. The partial index on the new items serves it, thus its cost grows with the new items only. */
export function threadsWithWakeItems(pool: Querier): ResultAsync<string[], DbError> {
    return tryQuery("inbox.threadsWithWakeItems", async () => {
        const { rows } = await pool.query<{ thread_id: string }>("SELECT DISTINCT thread_id FROM cortex_inbox_items WHERE state = 'new' AND wake");
        return rows.map((row) => row.thread_id);
    });
}

/** Decides if the turn that holds a thread still runs. A holder that does not run gives way, for example after a cancel. */
export type StillRuns = (turnId: string) => Promise<boolean>;

/**
 * A claim commits before its turn workflow starts, and in that gap the status of the workflow is unknown. Thus a
 * holder that claimed within this window holds the thread, whatever `stillRuns` gives. A host that fails to start the
 * turn releases the thread itself.
 */
export const CLAIM_START_GRACE_SECONDS = 10;

const HolderRowSchema = z.object({ active_turn_id: z.string().nullable(), recent: z.boolean().nullable() });

type Holder = { readonly kind: "no_thread" } | { readonly kind: "held"; readonly turnId: string } | { readonly kind: "free" };

function lockHolder(client: TransactionQuerier, threadId: string, stillRuns: StillRuns): ResultAsync<Holder, DbError> {
    return tryQuery("inbox.lockThread", async () => {
        const { rows } = await client.query(
            `SELECT active_turn_id, active_turn_claimed_at > clock_timestamp() - make_interval(secs => $2) AS recent
               FROM cortex_analysis_threads WHERE thread_id = $1 AND deleted_at IS NULL FOR UPDATE`,
            [threadId, CLAIM_START_GRACE_SECONDS],
        );
        return rows[0] === undefined ? undefined : HolderRowSchema.parse(rows[0]);
    }).andThen((row): ResultAsync<Holder, DbError> => {
        if (row === undefined) return okAsync({ kind: "no_thread" });
        const holder = row.active_turn_id;
        if (holder === null) return okAsync({ kind: "free" });
        if (row.recent === true) return okAsync({ kind: "held", turnId: holder });
        return ResultAsync.fromSafePromise(stillRuns(holder)).map((runs): Holder => (runs ? { kind: "held", turnId: holder } : { kind: "free" }));
    });
}

/** Take the thread for a turn. A turn that holds the thread already takes it again, and that changes no holder: no signal. */
function take(client: TransactionQuerier, threadId: string, turnId: string, userId: string | null, signal = true): ResultAsync<ThreadClaim, DbError> {
    return tryMutation("inbox.takeThread", () =>
        client.query(
            `UPDATE cortex_analysis_threads
                SET active_turn_id = $2, active_turn_user_id = $3, active_turn_claimed_at = clock_timestamp(), waits_for_person_since = NULL
              WHERE thread_id = $1`,
            [threadId, turnId, userId],
        ),
    )
        .andThen(() => (signal ? signalThreads(client, [threadId], "turn") : okAsync(undefined)))
        .map((): ThreadClaim => ({ kind: "claimed", turnId }));
}

/** Claim the thread for the turn of a person. The claim clears the mark of a thread that waits for a person. */
export function claimThreadForUser(
    pool: Connectable,
    request: { readonly threadId: string; readonly turnId: string; readonly userId: string | null; readonly stillRuns: StillRuns },
): ResultAsync<ThreadClaim, DbError> {
    return withTransaction(pool, "inbox.claimForUser", (client) =>
        lockHolder(client, request.threadId, request.stillRuns).andThen((holder): ResultAsync<ThreadClaim, DbError> => {
            if (holder.kind === "no_thread" || (holder.kind === "held" && holder.turnId !== request.turnId)) return okAsync(holder);
            return take(client, request.threadId, request.turnId, request.userId, holder.kind === "free");
        }),
    );
}

const FirstWakeRowSchema = z.object({ item_id: z.string() });
const CountRowSchema = z.object({ n: z.number() });

/**
 * Claim a free thread for a wake turn. The turn id comes from the first new wake item. A thread with no credential
 * gets the mark that it waits for a person, and its items stay `new` for the next turn of a person.
 */
export function claimThreadForWake(
    pool: Connectable,
    request: {
        readonly threadId: string;
        readonly capPerHour: number;
        readonly hasCredential: (threadId: string) => boolean;
        readonly stillRuns: StillRuns;
    },
): ResultAsync<WakeClaim, DbError> {
    return withTransaction(pool, "inbox.claimForWake", (client) =>
        lockHolder(client, request.threadId, request.stillRuns).andThen((holder): ResultAsync<WakeClaim, DbError> => {
            if (holder.kind !== "free") return okAsync(holder);
            return tryQuery("inbox.firstWake", async () => {
                const { rows } = await client.query(
                    "SELECT item_id FROM cortex_inbox_items WHERE thread_id = $1 AND state = 'new' AND wake ORDER BY seq LIMIT 1",
                    [request.threadId],
                );
                return rows[0] === undefined ? undefined : FirstWakeRowSchema.parse(rows[0]).item_id;
            }).andThen((firstId): ResultAsync<WakeClaim, DbError> => {
                if (firstId === undefined) return okAsync({ kind: "idle" });
                if (!request.hasCredential(request.threadId)) {
                    return markWaitsForPerson(client, request.threadId).map((): WakeClaim => ({ kind: "no_credential" }));
                }
                return wakesOfTheHour(client, request.threadId).andThen((wakes): ResultAsync<WakeClaim, DbError> => {
                    if (wakes >= request.capPerHour) return okAsync({ kind: "capped" });
                    const turnId = wakeTurnIdOf(firstId);
                    return tryMutation("inbox.recordWake", () =>
                        client.query("INSERT INTO cortex_thread_wakes (thread_id, turn_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [request.threadId, turnId]),
                    )
                        .andThen(() => take(client, request.threadId, turnId, null))
                        .map((): WakeClaim => ({ kind: "claimed", turnId, itemId: firstId }));
                });
            });
        }),
    );
}

/** Mark that the thread waits for a person, with the signal of the thread: the mark changes the attention of the thread. */
function markWaitsForPerson(client: TransactionQuerier, threadId: string): ResultAsync<void, DbError> {
    return tryMutation("inbox.waitForPerson", () =>
        client.query("UPDATE cortex_analysis_threads SET waits_for_person_since = COALESCE(waits_for_person_since, clock_timestamp()) WHERE thread_id = $1", [
            threadId,
        ]),
    ).andThen(() => signalThreads(client, [threadId], "turn"));
}

/** The wake turns of the thread in the last hour. The claim drops the older records, thus the table stays small. */
function wakesOfTheHour(client: TransactionQuerier, threadId: string): ResultAsync<number, DbError> {
    return tryMutation("inbox.pruneWakes", () =>
        client.query("DELETE FROM cortex_thread_wakes WHERE thread_id = $1 AND claimed_at <= clock_timestamp() - interval '1 hour'", [threadId]),
    ).andThen(() =>
        tryQuery("inbox.countWakes", async () => {
            const { rows } = await client.query("SELECT count(*)::int AS n FROM cortex_thread_wakes WHERE thread_id = $1", [threadId]);
            return CountRowSchema.parse(rows[0]).n;
        }),
    );
}

/**
 * Release the thread inside the transaction of the caller, when the turn holds it and the inbox has no new item.
 * `items_waiting` tells the turn to take its inbox again. A thread that the turn does not hold gives `released`.
 */
export function releaseThreadWith(
    client: TransactionQuerier,
    threadId: string,
    turnId: string,
    mode: "if-empty" | "always" = "if-empty",
): ResultAsync<ReleaseOutcome, DbError> {
    return lockHolder(client, threadId, () => Promise.resolve(true)).andThen((holder): ResultAsync<ReleaseOutcome, DbError> => {
        if (holder.kind !== "held" || holder.turnId !== turnId) return okAsync("released");
        if (mode === "always") return clearHolder(client, threadId);
        return tryQuery("inbox.waiting", async () => {
            const { rows } = await client.query("SELECT 1 FROM cortex_inbox_items WHERE thread_id = $1 AND state = 'new' LIMIT 1", [threadId]);
            return rows.length > 0;
        }).andThen((waiting): ResultAsync<ReleaseOutcome, DbError> => {
            if (waiting) return okAsync("items_waiting");
            return clearHolder(client, threadId);
        });
    });
}

function clearHolder(client: TransactionQuerier, threadId: string): ResultAsync<ReleaseOutcome, DbError> {
    return tryMutation("inbox.release", () =>
        client.query(
            "UPDATE cortex_analysis_threads SET active_turn_id = NULL, active_turn_user_id = NULL, active_turn_claimed_at = NULL WHERE thread_id = $1",
            [threadId],
        ),
    )
        .andThen(() => signalThreads(client, [threadId], "turn"))
        .map((): ReleaseOutcome => "released");
}

/** Release the thread in its own transaction. */
export function releaseThread(
    pool: Connectable,
    threadId: string,
    turnId: string,
    mode: "if-empty" | "always" = "if-empty",
): ResultAsync<ReleaseOutcome, DbError> {
    return withTransaction(pool, "inbox.releaseThread", (client) => releaseThreadWith(client, threadId, turnId, mode));
}

const WaitingRowSchema = z.object({ thread_id: z.string(), since: z.date() });

/** The threads of an analysis whose wake waits for a person, because the host gave no credential for the thread. */
export function queryThreadsWaitingForPerson(pool: Querier, analysisId: string): ResultAsync<{ readonly threadId: string; readonly since: string }[], DbError> {
    return tryQuery("inbox.waitingForPerson", async () => {
        const { rows } = await pool.query(
            `SELECT thread_id, waits_for_person_since AS since FROM cortex_analysis_threads
              WHERE analysis_id = $1 AND waits_for_person_since IS NOT NULL AND deleted_at IS NULL ORDER BY thread_id`,
            [analysisId],
        );
        return rows.map((row) => {
            const parsed = WaitingRowSchema.parse(row);
            return { threadId: parsed.thread_id, since: parsed.since.toISOString() };
        });
    });
}
