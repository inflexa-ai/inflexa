/**
 * The data profile of each index root: the rows of `cortex_index_root_profiles`. A index root profile belongs to no analysis and
 * to no project, thus its row is keyed by the index root alone.
 *
 * The start of an attempt ({@link claimIndexRootProfile}) and its end ({@link endIndexRootProfile}) each take the lock of
 * the row first, thus they are serial for one index root. A row and its workflow commit together.
 *
 * A `running` row whose workflow ended or does not exist reads as `failed`. It keeps that workflow until a claim or an
 * empty completion gives the id back, thus the caller can revoke its run session. A statement that
 * waits for a row lock sees the new row beside its old snapshot of `dbos.workflow_status`, thus a writer locks the row in
 * one statement and tests the workflow in the next one.
 *
 * Order of the row locks: the profile rows, by id; then what hangs on them. A removal and an empty completion take the
 * words by `file_key COLLATE "C"`, then the download rows in the same order. A removal then takes the left files by
 * `file_key COLLATE "C"`, then by index root, before the cascade, which would take them root by root. A claim of the
 * words that wait and an end take the left files by `file_key COLLATE "C"`.
 *
 * The times are `TIMESTAMPTZ` from the database clock, and each accessor gives them as ISO 8601 text.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import type { DataProfileItem, DataProfileResult, WithheldReason } from "../contracts/data-profile.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import { storedJson } from "../lib/stored-json.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import type { Querier } from "./db.js";
import { deleteOlderProfileNotes } from "./file-notes.js";
import { outsideFoldersSql } from "./file-rows.js";
import { queryShutParts, type AskedItem, type ShutParts, type ViewRoot } from "./word-rights.js";

export type IndexRootProfileLifecycleStatus = "pending" | "running" | "completed" | "failed";

export type IndexRootProfile = {
    readonly indexRootId: string;
    readonly status: IndexRootProfileLifecycleStatus;
    readonly error: string | null;
    /** ISO 8601. */
    readonly startedAt: string | null;
    /** ISO 8601. */
    readonly completedAt: string | null;
    readonly result: DataProfileResult | null;
    /** The DBOS workflow of the attempt that holds the row. */
    readonly workflowId: string | null;
    /** A change of the index root came while the attempt ran, thus the attempt covers less than the index root holds. */
    readonly requested: boolean;
    /** A file that left waits for a rewrite of the words, thus the index root needs a profile also with no change. */
    readonly wordsWait: boolean;
};

/** What a claim did: a profile runs and now has the request flag, or the row is the claim of the caller. */
export type IndexRootProfileClaim =
    | { readonly kind: "requested" }
    /** `deadWorkflowId`: the workflow of a `running` row that was dead, whose run session no code revoked. */
    | { readonly kind: "claimed"; readonly deadWorkflowId: string | null };

/** What an empty completion did: the attempt that runs keeps the row, or the row is completed. */
export type IndexRootProfileEmptyCompletion =
    | { readonly kind: "held" }
    /** `deadWorkflowId`: as in {@link IndexRootProfileClaim}. */
    | { readonly kind: "completed"; readonly deadWorkflowId: string | null };

/** The listing that an attempt covers. `listedAt`: from the clock of the database, as text, because a JS `Date` drops its microseconds. */
export type AttemptedListing = { readonly digest: string; readonly listedAt: string };

/** The last attempt over a listing of the files. `failures`: the failures in a row over these files, 0 for a success. */
export type LastProfileAttempt = {
    readonly digest: string;
    readonly failures: number;
    /** Since the time of its listing, from the clock of the database. */
    readonly hoursAgo: number;
    /** `false` unless the attempt succeeded over the current digest and a listed item outside the output folders changed after the attempt's listing. */
    readonly hasNewerItem: boolean;
    /** `false` unless the attempt succeeded over the current digest and words of the index root wait for a rewrite. */
    readonly wordsWait: boolean;
};

/**
 * How an attempt ends: completed with its result (none for an index root with no file to describe), failed with its
 * reason, or unchanged, which puts back what the last attempt left.
 */
export type IndexRootProfileEnding =
    /**
     * `attempt`: `null` for an index root with no file, and for a listing with no recorded time. `succeeded`: false when a
     * text has no embedding or a part did not land. `rewritten`: none of the
     * words that the attempt claimed is there any more, because it wrote them again, or it covers no file.
     */
    | {
          readonly status: "completed";
          readonly result: DataProfileResult | null;
          readonly attempt: (AttemptedListing & { readonly succeeded: boolean }) | null;
          readonly rewritten: boolean;
      }
    /** `failedListing`: the listing that the failure counts against, `null` for a failure that says nothing about the files. */
    | { readonly status: "failed"; readonly reason: string; readonly failedListing: AttemptedListing | null }
    | { readonly status: "unchanged" };

/** What an end did. `lost`: the row is not `running` under the workflow. `next`: the row is the claim of the next attempt. */
export type IndexRootProfileEnd =
    | { readonly kind: "lost" }
    | { readonly kind: "ended"; readonly startedAt: string; readonly completedAt: string }
    | { readonly kind: "next"; readonly startedAt: string; readonly completedAt: string };

const DEAD_WORKFLOW_ERROR = "The workflow of the profile stopped before the profile ended; the next trigger profiles the index root again";

// Both tests read the row of `dbos.workflow_status` by its key, never by a pattern: a safe id can hold `_`, which
// `LIKE` reads as a wildcard.
const LIVE_WORKFLOW = `w.status IN (${ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ")})`;
const JOIN_WORKFLOW = "LEFT JOIN dbos.workflow_status w ON w.workflow_uuid = p.workflow_id";
// `IS NOT TRUE` also holds for a workflow that does not exist, whose status is `NULL`.
const DEAD_IN_JOIN = `p.status = 'running' AND (${LIVE_WORKFLOW}) IS NOT TRUE`;
const STATUS_READ = `CASE WHEN ${DEAD_IN_JOIN} THEN 'failed' ELSE p.status END AS status,
                     CASE WHEN ${DEAD_IN_JOIN} THEN '${DEAD_WORKFLOW_ERROR}' ELSE p.error END AS error`;
const NO_ATTEMPT = "attempt_digest = NULL, attempt_failures = NULL, attempt_at = NULL, attempt_error = NULL";
const NOT_HELD = `(p.status <> 'running' OR NOT EXISTS (SELECT FROM dbos.workflow_status w WHERE w.workflow_uuid = p.workflow_id AND ${LIVE_WORKFLOW}))`;

/**
 * Whether the left file `left`, an alias of `cortex_left_files`, waits for a rewrite of the words of its index root: an
 * index root that its host protects lists its key, and its own index root is not protected. Each read of another row is a
 * scalar subquery, thus a probe of an index for each left file, also with no statistics.
 */
function waitsSql(left: string): string {
    return `(SELECT r.protected FROM cortex_index_root_profiles r WHERE r.index_root_id = ${left}.index_root_id) IS FALSE
        AND (SELECT true FROM cortex_listed_files l
             WHERE l.file_key = ${left}.file_key
               AND (SELECT h.protected FROM cortex_index_root_profiles h WHERE h.index_root_id = l.index_root_id)
             LIMIT 1) IS NOT NULL`;
}

const wordsWaitSql = (indexRootId: string): string => `EXISTS (SELECT FROM cortex_left_files f WHERE f.index_root_id = ${indexRootId} AND ${waitsSql("f")})`;

/** The CHECKs of the table type the status, and only the harness writes the result, from a `DataProfileResult`. */
type ProfileRow = {
    index_root_id: string;
    status: IndexRootProfileLifecycleStatus;
    error: string | null;
    started_at: Date | null;
    completed_at: Date | null;
    result: DataProfileResult | null;
    workflow_id: string | null;
    requested: boolean;
    words_wait: boolean;
};

const COLUMNS = `p.index_root_id, ${STATUS_READ}, p.started_at, p.completed_at, p.result, p.workflow_id, p.requested,
                 ${wordsWaitSql("p.index_root_id")} AS words_wait`;

function profileOf(row: ProfileRow): IndexRootProfile {
    return {
        indexRootId: row.index_root_id,
        status: row.status,
        error: row.error,
        startedAt: row.started_at?.toISOString() ?? null,
        completedAt: row.completed_at?.toISOString() ?? null,
        result: row.result,
        workflowId: row.workflow_id,
        requested: row.requested,
        wordsWait: row.words_wait,
    };
}

/** Make a `pending` row for an index root that has none. An item of an index root references its row. */
export function ensureIndexRootRow(q: Querier | TransactionQuerier, indexRootId: string): ResultAsync<void, DbError> {
    return tryMutation("indexRootProfiles.ensure", async () => {
        await q.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending') ON CONFLICT (index_root_id) DO NOTHING", [
            indexRootId,
        ]);
    });
}

type LockedRow = { status: IndexRootProfileLifecycleStatus; workflow_id: string | null };

/**
 * Make the row when it is absent, and lock it, in one statement. It waits for an open transaction that inserted the same
 * key. An insert with `DO NOTHING` and a locking read after it find no row when a removal commits between them. The update
 * sets no key column, thus the lock lets a write of an item take its key share.
 */
function lockOrInsertRow(client: TransactionQuerier, indexRootId: string): ResultAsync<LockedRow, DbError> {
    return tryMutation("indexRootProfiles.lockOrInsert", async () => {
        const { rows } = await client.query<LockedRow>(
            `INSERT INTO cortex_index_root_profiles AS p (index_root_id, status) VALUES ($1, 'pending')
             ON CONFLICT (index_root_id) DO UPDATE SET requested = p.requested
             RETURNING p.status, p.workflow_id`,
            [indexRootId],
        );
        return presentFirst(rows, "the row of an upsert with no WHERE");
    });
}

/**
 * Claim the row of an index root for the attempt `workflowId`, in the transaction that enqueues that workflow, or set
 * the request flag of the profile that runs. The earlier result stays until the attempt replaces it.
 */
export function claimIndexRootProfile(client: TransactionQuerier, indexRootId: string, workflowId: string): ResultAsync<IndexRootProfileClaim, DbError> {
    return lockOrInsertRow(client, indexRootId).andThen((row) =>
        tryMutation("indexRootProfiles.claim", async (): Promise<IndexRootProfileClaim> => {
            const running = row.status === "running";
            if (running) {
                const { rows } = await client.query<{ live: boolean }>(
                    `SELECT EXISTS (SELECT FROM dbos.workflow_status w WHERE w.workflow_uuid = $1 AND ${LIVE_WORKFLOW}) AS live`,
                    [row.workflow_id],
                );
                if (rows[0]?.live === true) {
                    await client.query("UPDATE cortex_index_root_profiles SET requested = true WHERE index_root_id = $1", [indexRootId]);
                    return { kind: "requested" };
                }
            }
            await client.query(
                `UPDATE cortex_index_root_profiles
                 SET status = 'running', workflow_id = $2, requested = false, error = NULL, started_at = NULL, completed_at = NULL
                 WHERE index_root_id = $1`,
                [indexRootId, workflowId],
            );
            return { kind: "claimed", deadWorkflowId: running ? row.workflow_id : null };
        }),
    );
}

/**
 * Keep the time when the last complete listing of an index root began, from the clock of the database. A writer of a
 * listing calls it after the items. A listing that ends after a newer one moves nothing back.
 */
export function recordIndexRootListing(q: Querier, indexRootId: string, listedAt: string): ResultAsync<void, DbError> {
    return tryMutation("indexRootProfiles.recordListing", async () => {
        await q.query("UPDATE cortex_index_root_profiles SET listed_at = GREATEST(listed_at, $2::timestamptz) WHERE index_root_id = $1", [
            indexRootId,
            listedAt,
        ]);
    });
}

/** Write the start time of the attempt `workflowId`, one time. A row that the attempt does not hold stays as it is. */
export function beginIndexRootProfile(pool: Querier, indexRootId: string, workflowId: string): ResultAsync<void, DbError> {
    return tryMutation("indexRootProfiles.begin", async () => {
        await pool.query(
            `UPDATE cortex_index_root_profiles SET started_at = clock_timestamp()
             WHERE index_root_id = $1 AND workflow_id = $2 AND status = 'running' AND started_at IS NULL`,
            [indexRootId, workflowId],
        );
    });
}

/**
 * The delete of the left files of the index root `$1` that the workflow `$2` claimed, and before it of the older notes
 * that these files shut: the dimensions, and the groups of the files, or each group for a file of any group. A note of the
 * generation of the row is one that the rewrite wrote, also after a cut listing.
 */
const DELETE_REWRITTEN = `WITH held AS (
        SELECT file_key, group_key, any_group FROM cortex_left_files
        WHERE index_root_id = $1 AND rewrite_id = $2 ORDER BY file_key COLLATE "C" FOR UPDATE),
    shut AS (SELECT count(*) AS files, bool_or(any_group) AS any_group, array_agg(group_key) AS groups FROM held),
    notes AS (
        DELETE FROM cortex_group_notes n USING shut s, cortex_index_root_profiles p
        WHERE n.owner_id = $1 AND n.owner_kind = 'index_root' AND p.index_root_id = $1 AND s.files > 0
          AND (n.generation IS NULL OR n.generation < p.notes_generation)
          AND (n.target = 'dimension' OR s.any_group OR n.key = ANY(s.groups)))
    DELETE FROM cortex_left_files WHERE index_root_id = $1 AND file_key = ANY(ARRAY(SELECT file_key FROM held))`;

/** The delete of each left file of the index root `$1`, for a row with no result, which has no words. */
const DELETE_LEFT = `WITH held AS (
        SELECT file_key FROM cortex_left_files WHERE index_root_id = $1 ORDER BY file_key COLLATE "C" FOR UPDATE)
    DELETE FROM cortex_left_files WHERE index_root_id = $1 AND file_key = ANY(ARRAY(SELECT file_key FROM held))`;

/**
 * The end of the attempt `workflowId`, in one transaction. It writes the result or the failure, and a failure keeps the
 * earlier result. An `unchanged` end keeps the result and the last attempt, and it is `failed` when that attempt left an
 * error. When the request flag is set, the row becomes the claim of `nextWorkflowId`, which the caller enqueues
 * in the same transaction.
 *
 * A completed end with `rewritten` deletes the left files that the workflow claimed, and the notes that they shut
 * ({@link DELETE_REWRITTEN}). With no result, it deletes each left file of the index root. Each other end keeps them,
 * because its older notes can still be there, thus the words stay shut.
 */
export function endIndexRootProfile(
    client: TransactionQuerier,
    indexRootId: string,
    workflowId: string,
    end: IndexRootProfileEnding,
    nextWorkflowId: string,
): ResultAsync<IndexRootProfileEnd, DbError> {
    return tryMutation("indexRootProfiles.end", async (): Promise<IndexRootProfileEnd> => {
        const locked = await client.query<{ requested: boolean; started_at: Date | null }>(
            `SELECT requested, started_at FROM cortex_index_root_profiles
             WHERE index_root_id = $1 AND workflow_id = $2 AND status = 'running' FOR UPDATE`,
            [indexRootId, workflowId],
        );
        const row = locked.rows[0];
        if (row === undefined) return { kind: "lost" };
        if (end.status === "completed" && end.rewritten) {
            if (end.result === null) await client.query(DELETE_LEFT, [indexRootId]);
            else await client.query(DELETE_REWRITTEN, [indexRootId, workflowId]);
        }

        const completed = end.status === "completed";
        const writesAttempt = completed || (end.status === "failed" && end.failedListing !== null);
        const listing = end.status === "completed" ? end.attempt : end.status === "failed" ? end.failedListing : null;
        const next = row.requested;
        const { rows } = await client.query<{ at: Date }>(
            `UPDATE cortex_index_root_profiles AS p SET
                 result = CASE WHEN $2 THEN $3::jsonb ELSE p.result END,
                 status = CASE WHEN $5::text IS NOT NULL THEN 'running' WHEN $2 OR ($6 AND p.attempt_error IS NULL) THEN 'completed' ELSE 'failed' END,
                 error = CASE WHEN $5::text IS NULL THEN CASE WHEN $6 THEN p.attempt_error ELSE $4::text END END,
                 attempt_digest = CASE WHEN $7 THEN $8::text ELSE p.attempt_digest END,
                 attempt_failures = CASE
                     WHEN NOT $7 THEN p.attempt_failures
                     WHEN $8::text IS NULL THEN NULL
                     WHEN $10::boolean THEN 0
                     WHEN p.attempt_digest = $8::text THEN p.attempt_failures + 1
                     ELSE 1 END,
                 attempt_at = CASE WHEN $7 THEN $9::timestamptz ELSE p.attempt_at END,
                 attempt_error = CASE WHEN $7 THEN $4::text ELSE p.attempt_error END,
                 workflow_id = COALESCE($5, p.workflow_id),
                 requested = false,
                 started_at = CASE WHEN $5::text IS NULL THEN COALESCE(p.started_at, t.at) END,
                 completed_at = CASE WHEN $5::text IS NULL THEN t.at END
             FROM (SELECT clock_timestamp() AS at) AS t
             WHERE p.index_root_id = $1
             RETURNING t.at`,
            [
                indexRootId,
                completed,
                end.status === "completed" && end.result !== null ? storedJson(end.result) : null,
                end.status === "failed" ? end.reason : null,
                next ? nextWorkflowId : null,
                end.status === "unchanged",
                writesAttempt,
                listing?.digest ?? null,
                listing?.listedAt ?? null,
                end.status === "completed" && end.attempt?.succeeded === true,
            ],
        );
        const { at } = presentFirst(rows, "the row that the end holds locked");
        return { kind: next ? "next" : "ended", startedAt: (row.started_at ?? at).toISOString(), completedAt: at.toISOString() };
    });
}

/**
 * The time of the database, and the last attempt of the row: `null` for no row and for a row with no attempt.
 *
 * A success rests only while no listed item is newer than the listing of its attempt. The digest alone cannot tell: a
 * refresh with an old listing can delete an item, and its note goes by cascade, then the file comes back with the same
 * version. `changed_at` holds for this, because the database clock sets it at each insert and at each new version, thus
 * an item that comes back is newer. An item in one of `outputFolders` does not count. A success does not rest while words
 * wait, because a file that left changes no listed item.
 */
export function readAttemptState(
    q: Querier,
    indexRootId: string,
    listing: { readonly digest: string; readonly outputFolders: readonly string[] },
): ResultAsync<{ readonly now: string; readonly last: LastProfileAttempt | null }, DbError> {
    return tryQuery("indexRootProfiles.readAttemptState", async () => {
        const { rows } = await q.query<{ now: string } & (LastProfileAttempt | { digest: null })>(
            // The check of the table makes the count and the time present with the digest.
            `SELECT clock_timestamp()::text AS now, p.attempt_digest AS digest, p.attempt_failures AS failures,
                    (EXTRACT(EPOCH FROM clock_timestamp() - p.attempt_at) / 3600)::float8 AS "hoursAgo",
                    CASE WHEN p.attempt_digest = $3 AND p.attempt_failures = 0 THEN EXISTS (
                        SELECT FROM cortex_listed_files i
                        WHERE i.index_root_id = $1 AND i.changed_at > p.attempt_at AND ${outsideFoldersSql("i.path", "$2")}
                    ) ELSE false END AS "hasNewerItem",
                    CASE WHEN p.attempt_digest = $3 AND p.attempt_failures = 0 THEN ${wordsWaitSql("$1")} ELSE false END AS "wordsWait"
             FROM (SELECT) AS one LEFT JOIN cortex_index_root_profiles p ON p.index_root_id = $1`,
            [indexRootId, [...listing.outputFolders], listing.digest],
        );
        const { now, ...last } = presentFirst(rows, "the row of a join over one row");
        return { now, last: last.digest === null ? null : last };
    });
}

/** A row of {@link lockIndexRootProfiles}, with its stored status and not the status that a reader sees. */
export type LockedIndexRootProfile = {
    readonly indexRootId: string;
    readonly status: IndexRootProfileLifecycleStatus;
    readonly workflowId: string | null;
};

/** Lock the rows of the given index roots, in the order of the ids, thus two removals cannot deadlock. */
export function lockIndexRootProfiles(client: TransactionQuerier, indexRootIds: readonly string[]): ResultAsync<LockedIndexRootProfile[], DbError> {
    if (indexRootIds.length === 0) return okAsync([]);
    return tryQuery("indexRootProfiles.lock", async () => {
        const { rows } = await client.query<LockedRow & { index_root_id: string }>(
            `SELECT index_root_id, status, workflow_id FROM cortex_index_root_profiles
             WHERE index_root_id = ANY($1::text[]) ORDER BY index_root_id FOR UPDATE`,
            [[...indexRootIds]],
        );
        return rows.map((row) => ({ indexRootId: row.index_root_id, status: row.status, workflowId: row.workflow_id }));
    });
}

/**
 * Complete the profile of an index root with no file to describe in the transaction of the caller. The last attempt goes.
 * The caller sets `keepsNotes` when its listing does not prove that the other files are gone, so the result and notes
 * stay, else the older notes go, as at the end of a replace
 * ({@link deleteOlderProfileNotes}), and the words on the files in `outputFolders` stay. The listed files follow the
 * listing. The first statement holds the lock of the row until the commit: it waits for a
 * page of a replace that holds the share lock of the row, so a delete takes a new snapshot after that page commits. The
 * write takes a generation for the row, thus a replace of an earlier attempt that ends later writes nothing. A replace
 * that a later claim starts waits for the commit, then takes a newer generation and keeps its notes, because nothing
 * deletes after the completion. A row whose workflow runs keeps its attempt and its notes: `held`. A row whose workflow
 * is dead is completed too, because no trigger may follow to claim it.
 */
export function completeEmptyIndexRootProfile(
    client: TransactionQuerier,
    indexRootId: string,
    { keepsNotes, outputFolders }: { readonly keepsNotes: boolean; readonly outputFolders: readonly string[] },
): ResultAsync<IndexRootProfileEmptyCompletion, DbError> {
    return lockOrInsertRow(client, indexRootId).andThen((row) =>
        tryMutation("indexRootProfiles.completeEmpty", async () => {
            const { rows } = await client.query<{ generation: string }>(
                `UPDATE cortex_index_root_profiles AS p SET
                     status = 'completed', error = NULL, started_at = t.at, completed_at = t.at,
                     result = CASE WHEN $2::boolean THEN p.result ELSE NULL END, workflow_id = NULL, requested = false, ${NO_ATTEMPT},
                     notes_generation = GREATEST(p.notes_generation, nextval('cortex_notes_generation'))
                 FROM (SELECT clock_timestamp() AS at) AS t
                 WHERE p.index_root_id = $1 AND ${NOT_HELD}
                 RETURNING p.notes_generation::text AS generation`,
                [indexRootId, keepsNotes],
            );
            // A `running` row that the update takes is dead.
            const deadWorkflowId = row.status === "running" ? row.workflow_id : null;
            return rows[0] === undefined ? undefined : { deadWorkflowId, generation: rows[0].generation };
        }).andThen((completed): ResultAsync<IndexRootProfileEmptyCompletion, DbError> => {
            if (completed === undefined) return okAsync({ kind: "held" });
            const done = { kind: "completed", deadWorkflowId: completed.deadWorkflowId } as const;
            if (keepsNotes) return okAsync(done);
            return deleteOlderProfileNotes(client, indexRootId, completed.generation, outputFolders)
                .andThen(() => tryMutation("indexRootProfiles.completeEmpty.left", () => client.query(DELETE_LEFT, [indexRootId])))
                .map(() => done);
        }),
    );
}

/**
 * Write the facts of an index root as the result of its profile, only when the row is still the one that the caller saw.
 * The caller reads the row, then reads the files for a long time with no lock, and `seen` is that read, or `undefined`
 * for no row. `completed_at` is the revision of the row: each end and each write of facts sets it. `ok(false)`: the
 * write changed nothing, because a workflow holds the row, or a later write set another revision, or a removal deleted
 * the row. For `seen` `undefined`, the write makes the row, and it writes over a row that appeared only when that row has
 * no revision.
 *
 * A `failed` row keeps its status and its error, because the next profile starts from that status. A `running` row here
 * is dead: it keeps its status and its workflow, thus it reads as `failed` and the next claim gets the id. Each other row
 * becomes `completed`.
 *
 * Facts with another digest than the last attempt clear that attempt. Facts with the same digest keep it, thus a
 * refresh with no change does not end the wait after a failure.
 *
 * `completeListing`: the listing that gave the facts reached its end.
 */
export function updateIndexRootFacts(
    pool: Querier & Connectable,
    indexRootId: string,
    seen: IndexRootProfile | undefined,
    result: DataProfileResult,
    completeListing: boolean,
): ResultAsync<boolean, DbError> {
    // `seen` holds the revision of the row with milliseconds, and the column holds microseconds.
    // A dead attempt can have no start. After a complete listing, `listed_at` is then the start, because a later start
    // reads as an attempt that saved no listing. After a truncated listing, `listed_at` is of an earlier listing, thus the
    // start is the time of the write, and the index root stays `failed`.
    const text = `UPDATE cortex_index_root_profiles AS p SET
                      result = $2::jsonb,
                      status = CASE WHEN p.status IN ('failed', 'running') THEN p.status ELSE 'completed' END,
                      started_at = COALESCE(p.started_at, CASE WHEN $4::boolean THEN p.listed_at END, clock_timestamp()),
                      completed_at = clock_timestamp(),
                      attempt_digest = CASE WHEN p.attempt_digest = $5 THEN p.attempt_digest END,
                      attempt_failures = CASE WHEN p.attempt_digest = $5 THEN p.attempt_failures END,
                      attempt_at = CASE WHEN p.attempt_digest = $5 THEN p.attempt_at END,
                      attempt_error = CASE WHEN p.attempt_digest = $5 THEN p.attempt_error END
                  WHERE p.index_root_id = $1 AND ${NOT_HELD}
                    AND date_trunc('milliseconds', p.completed_at) IS NOT DISTINCT FROM $3::timestamptz`;
    return withTransaction(pool, "indexRootProfiles.updateFacts", (client) => {
        // A read that saw a row never makes one, because a removal can delete the row after the read.
        const locked =
            seen === undefined ? lockOrInsertRow(client, indexRootId).map(() => undefined) : lockIndexRootProfiles(client, [indexRootId]).map(() => undefined);
        return locked.andThen(() =>
            tryMutation("indexRootProfiles.updateFacts.write", async () => {
                const values = [indexRootId, storedJson(result), seen?.completedAt ?? null, completeListing, result.inputSignature.digest];
                const { rowCount } = await client.query(text, values);
                return (rowCount ?? 0) > 0;
            }),
        );
    });
}

/** The rows of the given index roots, in one statement, in the order of the index root id. A index root with no row is absent. */
export function readIndexRootProfiles(pool: Querier, indexRootIds: readonly string[]): ResultAsync<IndexRootProfile[], DbError> {
    if (indexRootIds.length === 0) return okAsync([]);
    return tryQuery("indexRootProfiles.read", async () => {
        const { rows } = await pool.query<ProfileRow>({
            text: `SELECT ${COLUMNS} FROM cortex_index_root_profiles p ${JOIN_WORKFLOW}
                   WHERE p.index_root_id = ANY($1::text[]) ORDER BY p.index_root_id`,
            values: [[...indexRootIds]],
        });
        return rows.map(profileOf);
    });
}

/** The value of the host for the index root, as the last look got it. It makes the row when there is none. */
export function setIndexRootProtected(q: Querier, indexRootId: string, isProtected: boolean): ResultAsync<void, DbError> {
    return tryMutation("indexRootProfiles.setProtected", async () => {
        await q.query(
            `INSERT INTO cortex_index_root_profiles AS p (index_root_id, status, protected) VALUES ($1, 'pending', $2)
             ON CONFLICT (index_root_id) DO UPDATE SET protected = EXCLUDED.protected WHERE p.protected <> EXCLUDED.protected`,
            [indexRootId, isProtected],
        );
    });
}

/** The groups whose words wait. "all": each group. null: no word of the index root waits. */
export type WaitingWords = { readonly groups: ReadonlySet<string> | "all" } | null;

/**
 * The claim of the words that wait, as one statement. It takes the profile row, then the files that the workflow `$2`
 * holds, or, when it holds none, each file that waits. Thus a call again marks no file that left after the first call.
 */
const CLAIM_WAITING = `WITH root AS (SELECT index_root_id FROM cortex_index_root_profiles WHERE index_root_id = $1 FOR NO KEY UPDATE),
    held AS (
        SELECT f.file_key, f.group_key, f.any_group FROM cortex_left_files f
        WHERE f.index_root_id = (SELECT index_root_id FROM root)
          AND CASE WHEN EXISTS (SELECT FROM cortex_left_files c WHERE c.index_root_id = $1 AND c.rewrite_id = $2)
                   THEN f.rewrite_id = $2 ELSE ${waitsSql("f")} END
        ORDER BY f.file_key COLLATE "C" FOR UPDATE),
    marked AS (
        UPDATE cortex_left_files SET rewrite_id = $2
        WHERE index_root_id = $1 AND file_key = ANY(ARRAY(SELECT file_key FROM held)) AND rewrite_id IS DISTINCT FROM $2)
    SELECT count(*)::int AS files, bool_or(any_group) AS any_group, array_agg(group_key) FILTER (WHERE group_key IS NOT NULL) AS groups
    FROM held`;

/** Mark each left file that waits with the workflow, and give the groups. A call again with the same workflow gives the same answer. */
export function claimWaitingWords(q: Querier, indexRootId: string, workflowId: string): ResultAsync<WaitingWords, DbError> {
    return tryMutation("indexRootProfiles.claimWaitingWords", async (): Promise<WaitingWords> => {
        const { rows } = await q.query<{ files: number; any_group: boolean | null; groups: string[] | null }>({
            text: CLAIM_WAITING,
            values: [indexRootId, workflowId],
        });
        const { files, any_group, groups } = presentFirst(rows, "the row of an aggregate");
        if (files === 0) return null;
        return { groups: any_group === true ? "all" : new Set(groups) };
    });
}

/** Why a search does not have the files of an index root. */
export type UnreadIndexRootReason = "not_indexed" | "indexing" | "failed";

/**
 * The index roots of `indexRootIds` whose files a search does not have, each with its reason, in one statement. An index
 * root that is not in the map was read. A `failed` index root can still have the items of an earlier listing.
 */
export function queryUnreadIndexRoots(q: Querier, indexRootIds: readonly string[]): ResultAsync<ReadonlyMap<string, UnreadIndexRootReason>, DbError> {
    if (indexRootIds.length === 0) return okAsync(new Map<string, UnreadIndexRootReason>());
    return tryQuery("indexRootProfiles.queryUnread", async () => {
        const { rows } = await q.query<{ index_root_id: string; reason: UnreadIndexRootReason }>({
            text: `SELECT asked.index_root_id,
                          CASE r.status WHEN 'running' THEN 'indexing' WHEN 'failed' THEN 'failed' ELSE 'not_indexed' END AS reason
                   FROM unnest($1::text[]) AS asked(index_root_id)
                   LEFT JOIN (
                       SELECT p.index_root_id, ${STATUS_READ}, p.started_at, p.listed_at
                       FROM cortex_index_root_profiles p ${JOIN_WORKFLOW}
                   ) AS r ON r.index_root_id = asked.index_root_id
                   WHERE r.status IS NULL
                      OR (r.status IN ('pending', 'running') AND r.listed_at IS NULL
                          AND NOT EXISTS (SELECT FROM cortex_listed_files i WHERE i.index_root_id = asked.index_root_id))
                      OR (r.status = 'failed' AND (r.listed_at IS NULL OR r.started_at IS NULL OR r.listed_at < r.started_at))`,
            values: [[...indexRootIds]],
        });
        return new Map(rows.map((row) => [row.index_root_id, row.reason]));
    });
}

/** A row of {@link readBoundedIndexRootProfiles}. */
export type BoundedIndexRootProfile = {
    readonly indexRootId: string;
    readonly status: IndexRootProfileLifecycleStatus;
    /** With `withheld`, a fixed text: the reason of a failure can hold words about the files. */
    readonly error: string | null;
    /** ISO 8601. */
    readonly startedAt: string | null;
    /** ISO 8601. */
    readonly completedAt: string | null;
    /** Whether the row holds a result, within the bound of the read or past it. */
    readonly hasResult: boolean;
    /** The result of a row within the bound of the read, else `null`. */
    readonly result: DataProfileResult | null;
    /** Why the overview of the result, or the reason of the failure, is not here. `null` when the row gives each word that it holds. */
    readonly withheld: Extract<WithheldReason, "protected_files"> | null;
    /** The items of the result whose words are not here, by id, each with its reason. */
    readonly withheldItems: ReadonlyMap<string, WithheldReason>;
    /** The count of the files of the result, or `null` when the row holds no result. */
    readonly fileCount: number | null;
};

type BoundedRow = Omit<ProfileRow, "workflow_id" | "requested" | "words_wait"> & {
    has_result: boolean;
    kept_files: number | null;
};

const NOTHING_SHUT: ShutParts = { overview: false, items: new Map() };

const WITHHELD_ERROR = "The last profile of this drive failed. This drive holds protected files, thus the reason is not shown.";

/** The items of a result, as the rule of the words asks for them. A stored path starts with `/project/{indexRootId}/`. */
function askedItems(indexRootId: string, { items }: DataProfileResult): AskedItem[] {
    const root = `/project/${indexRootId}/`;
    return items.flatMap(({ id, target }): AskedItem[] => {
        if (target.kind === "unclassified") return [];
        if (target.kind === "group") return [{ id, kind: "group" }];
        return [{ id, kind: "file", path: target.path.startsWith(root) ? target.path.slice(root.length) : target.path, fileKey: target.fileKey }];
    });
}

/**
 * A result with the paths and the counts of each item, and with no words and no columns of the parts that are shut. An
 * agent gave the name of a group, and the id comes from the name, thus a shut group takes its pattern and a new id.
 */
function withoutShutWords(result: DataProfileResult, shut: ShutParts): Pick<BoundedIndexRootProfile, "result" | "withheldItems"> {
    const newIds = new Map(
        result.items.flatMap(({ id, target }, index) => (target.kind === "group" && shut.items.has(id) ? [[id, `protected/${index + 1}`] as const] : [])),
    );
    const idNow = (id: string): string => newIds.get(id) ?? id;
    const withheldItems = new Map<string, WithheldReason>();
    const items = result.items.map((item): DataProfileItem => {
        const { id, target, facts } = item;
        const within = item.within === null ? null : idNow(item.within);
        const reason = target.kind === "unclassified" ? (shut.overview ? "protected_files" : undefined) : shut.items.get(id);
        if (reason === undefined) return { ...item, within };
        withheldItems.set(idNow(id), reason);
        const named = target.kind === "group" ? { ...target, name: facts.pattern } : target;
        return { ...item, id: idNow(id), target: named, facts: { ...facts, header: null }, note: null, within };
    });
    return { result: { ...result, items, overview: shut.overview ? null : result.overview }, withheldItems };
}

/**
 * The rows of the given index roots in the order of the ids, for a reader whose view holds `viewRoots`. A index root with
 * no row is absent. Only the first `fullResults` rows that hold a result give it. Each other row gives only the parts of
 * its result that state its file count, thus the bytes of the read stay bounded when the ids name many index roots.
 *
 * The rights are those of the search (`word-rights.ts`): a file that a protected index root of the view lists has its name
 * and its counts only, also when the profile of an open index root describes it. The stored result keeps the words, thus
 * they are there again when the index root is open again.
 */
export function readBoundedIndexRootProfiles(
    pool: Querier,
    indexRootIds: readonly string[],
    fullResults: number,
    viewRoots: readonly ViewRoot[],
): ResultAsync<BoundedIndexRootProfile[], DbError> {
    if (indexRootIds.length === 0) return okAsync([]);
    return readBoundedRows(pool, indexRootIds, fullResults).andThen((rows) => {
        const asked = rows.flatMap(({ index_root_id, result, error }) =>
            result === null && error === null ? [] : [{ indexRootId: index_root_id, items: result === null ? [] : askedItems(index_root_id, result) }],
        );
        const shutParts = asked.length === 0 ? okAsync<ReadonlyMap<string, ShutParts>, DbError>(new Map()) : queryShutParts(pool, viewRoots, asked);
        return shutParts.map((parts) =>
            rows.map((row): BoundedIndexRootProfile => {
                const shut = parts.get(row.index_root_id) ?? NOTHING_SHUT;
                const { result, withheldItems } =
                    row.result === null ? { result: null, withheldItems: NOTHING_SHUT.items } : withoutShutWords(row.result, shut);
                return {
                    indexRootId: row.index_root_id,
                    status: row.status,
                    error: row.error !== null && shut.overview ? WITHHELD_ERROR : row.error,
                    startedAt: row.started_at?.toISOString() ?? null,
                    completedAt: row.completed_at?.toISOString() ?? null,
                    hasResult: row.has_result,
                    result,
                    withheld: shut.overview ? "protected_files" : null,
                    withheldItems,
                    fileCount: row.kept_files,
                };
            }),
        );
    });
}

function readBoundedRows(pool: Querier, indexRootIds: readonly string[], fullResults: number): ResultAsync<BoundedRow[], DbError> {
    return tryQuery("indexRootProfiles.readBounded", async () => {
        const { rows } = await pool.query<BoundedRow>({
            text: `SELECT p.index_root_id, ${STATUS_READ}, p.started_at, p.completed_at,
                          p.result IS NOT NULL AS has_result,
                          CASE WHEN count(*) FILTER (WHERE p.result IS NOT NULL) OVER (ORDER BY asked.ord) <= $2 THEN p.result END AS result,
                          p.result -> 'partition' -> 'keptFiles' AS kept_files
                   FROM (
                       SELECT index_root_id, min(ord) AS ord
                       FROM unnest($1::text[]) WITH ORDINALITY AS u(index_root_id, ord)
                       GROUP BY index_root_id
                   ) AS asked
                   JOIN cortex_index_root_profiles p ON p.index_root_id = asked.index_root_id
                   ${JOIN_WORKFLOW}
                   ORDER BY asked.ord`,
            values: [[...indexRootIds], fullResults],
        });
        return rows;
    });
}

/** The most ids that {@link listIndexRootProfileIds} gives in one call. */
export const INDEX_ROOT_ID_PAGE_MAX = 1000;

/**
 * The ids of the index roots that have a profile row, after `after` (from the first id when `after` is `null`), in the
 * order of the key, at most `limit`, in one range of the key. The limit clamps to 1 to {@link INDEX_ROOT_ID_PAGE_MAX},
 * thus a page shorter than the clamped limit is the last page. An embedder calls it to find the index roots that it
 * removed. A listed file and a group note of an index root reference its row.
 */
export function listIndexRootProfileIds(q: Querier, after: string | null, limit: number): ResultAsync<string[], DbError> {
    return tryQuery("indexRootProfiles.listIds", async () => {
        const { rows } = await q.query<{ index_root_id: string }>({
            text: "SELECT index_root_id FROM cortex_index_root_profiles WHERE index_root_id > $1 ORDER BY index_root_id LIMIT $2",
            // The check of the table refuses an empty id, and `''` sorts before each other text, thus `''` starts at the first id.
            values: [after ?? "", Math.min(Math.max(Math.trunc(limit), 1), INDEX_ROOT_ID_PAGE_MAX)],
        });
        return rows.map((row) => row.index_root_id);
    });
}

/**
 * The delete of the profile rows of the index roots `$1`. Their listed files and group notes go by cascade. The words
 * that a profile wrote and the download rows have no foreign key, thus the statement deletes them: those of the files
 * that the index roots list and those written for them, unless another index root lists the file. The words of a step
 * stay. It locks and deletes the left files in the order of the cleanup. Each CTE reads the listing from before the
 * cascade.
 */
const DELETE_PROFILES = `WITH held_roots AS (
        SELECT index_root_id FROM cortex_index_root_profiles WHERE index_root_id = ANY($1::text[]) ORDER BY index_root_id FOR UPDATE),
    listed AS (
        SELECT DISTINCT file_key FROM cortex_listed_files WHERE index_root_id = ANY($1::text[]) AND file_key IS NOT NULL),
    held_words AS (
        SELECT n.file_key FROM cortex_file_notes n
        WHERE n.file_key = ANY(ARRAY(
                SELECT file_key FROM cortex_file_notes WHERE index_root_id = ANY($1::text[])
                UNION ALL
                SELECT file_key FROM listed))
          AND n.index_root_id IS NOT NULL
          AND (SELECT count(*) FROM held_roots) >= 0
          AND NOT EXISTS (SELECT FROM cortex_listed_files o WHERE o.file_key = n.file_key AND o.index_root_id <> ALL($1::text[]))
        ORDER BY n.file_key COLLATE "C" FOR UPDATE),
    words AS (DELETE FROM cortex_file_notes n USING held_words h WHERE n.file_key = h.file_key RETURNING 1),
    held_downloads AS (
        SELECT d.file_key FROM cortex_downloads d
        WHERE d.file_key = ANY(ARRAY(
                SELECT file_key FROM cortex_downloads WHERE index_root_id = ANY($1::text[])
                UNION ALL
                SELECT file_key FROM listed))
          AND (SELECT count(*) FROM words) >= 0
          AND NOT EXISTS (SELECT FROM cortex_listed_files o WHERE o.file_key = d.file_key AND o.index_root_id <> ALL($1::text[]))
        ORDER BY d.file_key COLLATE "C" FOR UPDATE),
    downloads AS (DELETE FROM cortex_downloads d USING held_downloads h WHERE d.file_key = h.file_key RETURNING 1),
    held_left AS (
        SELECT FROM cortex_left_files WHERE index_root_id = ANY($1::text[]) AND (SELECT count(*) FROM downloads) >= 0
        ORDER BY file_key COLLATE "C", index_root_id FOR UPDATE),
    gone_left AS (DELETE FROM cortex_left_files WHERE index_root_id = ANY($1::text[]) AND (SELECT count(*) FROM held_left) >= 0 RETURNING 1)
    DELETE FROM cortex_index_root_profiles WHERE index_root_id = ANY($1::text[]) AND (SELECT count(*) FROM gone_left) >= 0`;

/** Delete the rows of a set of index roots, in one statement, and give the count. An empty set sends no statement. */
export function deleteIndexRootProfiles(q: Querier | TransactionQuerier, indexRootIds: readonly string[]): ResultAsync<number, DbError> {
    if (indexRootIds.length === 0) return okAsync(0);
    return tryMutation("indexRootProfiles.delete", async () => {
        const { rowCount } = await q.query(DELETE_PROFILES, [[...indexRootIds]]);
        return rowCount ?? 0;
    });
}
