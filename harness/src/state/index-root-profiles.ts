/**
 * The data profile of each index root: the rows of `cortex_index_root_profiles`. A index root profile belongs to no analysis and
 * to no project, thus its row is keyed by the index root alone.
 *
 * A trigger repeats two writes until one of them changes the row: {@link requestIndexRootProfile} sets the request flag
 * of a `running` row, else {@link claimIndexRootProfile} claims the row and writes the id of the new workflow. The
 * terminal write changes the row only when the row names its own workflow, and it gives back the flag that it
 * cleared, thus a change during a profile starts one more attempt. Each write of a trigger and of an attempt is one
 * statement on one row.
 *
 * The terminal write keeps on the row the attempt that ended it and the flag that it cleared (`ended_by`,
 * `end_requested`), and the same write of the same attempt gives that outcome again. A step of DBOS that crashes after
 * its write committed and before DBOS recorded it runs the write again, and the second run must not find a row that it
 * cannot tell from the row of another attempt. The claim of the next attempt reads the same record.
 *
 * The times are `TIMESTAMPTZ` from the database clock, and each accessor gives them as ISO 8601 text.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import type { DataProfileResult } from "../contracts/data-profile.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import { storedJson } from "../lib/stored-json.js";
import type { Querier } from "./db.js";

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
};

/**
 * Outcome of a terminal write. `stamped: false` when the row does not name the workflow, or is neither `running` nor
 * ended by this workflow with this status. `requested` is the flag that the write cleared: when it is set, the
 * workflow starts the next attempt. A second write of the same workflow and status gives the first outcome again.
 */
export type IndexRootProfileTerminalWrite =
    | { readonly stamped: false }
    | { readonly stamped: true; readonly requested: boolean; readonly startedAt: string; readonly completedAt: string };

/**
 * A claim commits before its workflow starts. Thus the orphan reconcile fails a claim whose workflow does not exist
 * only past this age, and it never fails the claim of another trigger between its commit and its start.
 */
export const INDEX_ROOT_PROFILE_CLAIM_GRACE_MS = 60_000;

const ORPHAN_ERROR = "The workflow of the profile ended, or it never started; the next trigger profiles the index root again";

/**
 * The statuses of a DBOS workflow that still runs. The reconcile reads the row of `dbos.workflow_status` by its key,
 * never by a pattern: a safe id can hold `_`, which `LIKE` reads as a wildcard.
 */
const ACTIVE_WORKFLOW_STATUSES = ["PENDING", "ENQUEUED", "DELAYED"] as const;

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
};

const COLUMNS = "index_root_id, status, error, started_at, completed_at, result, workflow_id, requested";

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
    };
}

/** Make a `pending` row for an index root that has none. An item of an index root references its row. */
export function ensureIndexRootRow(pool: Querier, indexRootId: string): ResultAsync<void, DbError> {
    return tryMutation("indexRootProfiles.ensure", async () => {
        await pool.query({
            text: "INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending') ON CONFLICT (index_root_id) DO NOTHING",
            values: [indexRootId],
        });
    });
}

/** Set the request flag of a `running` row. `ok(false)`: the index root has no `running` row, and the trigger claims it. */
export function requestIndexRootProfile(pool: Querier, indexRootId: string): ResultAsync<boolean, DbError> {
    return tryMutation("indexRootProfiles.request", async () => {
        const { rowCount } = await pool.query({
            text: "UPDATE cortex_index_root_profiles SET requested = true WHERE index_root_id = $1 AND status = 'running'",
            values: [indexRootId],
        });
        return (rowCount ?? 0) > 0;
    });
}

/**
 * Claim the row of an index root for a new attempt: insert it, or move it from each state but `running` to `running`, and
 * write the id of the workflow that the trigger starts next. The earlier result stays until the attempt replaces it.
 * `ok(false)`: a `running` row holds the index root, and the trigger sets its flag.
 */
export function claimIndexRootProfile(pool: Querier, indexRootId: string, workflowId: string): ResultAsync<boolean, DbError> {
    return tryMutation("indexRootProfiles.claim", async () => {
        const { rowCount } = await pool.query({
            text: `INSERT INTO cortex_index_root_profiles AS p (index_root_id, status, started_at, workflow_id)
                   VALUES ($1, 'running', clock_timestamp(), $2)
                   ON CONFLICT (index_root_id) DO UPDATE SET
                     status = 'running', error = NULL, started_at = EXCLUDED.started_at, completed_at = NULL,
                     workflow_id = EXCLUDED.workflow_id, requested = false, ended_by = NULL, end_requested = NULL
                   WHERE p.status <> 'running'`,
            values: [indexRootId, workflowId],
        });
        return (rowCount ?? 0) > 0;
    });
}

type TerminalRow = { requested: boolean; started_at: Date; completed_at: Date };

function terminalWriteOf(rows: readonly TerminalRow[]): IndexRootProfileTerminalWrite {
    const row = rows[0];
    return row === undefined
        ? { stamped: false }
        : { stamped: true, requested: row.requested, startedAt: row.started_at.toISOString(), completedAt: row.completed_at.toISOString() };
}

/**
 * The terminal write of the workflow `workflowId`: it changes a `running` row that names this workflow, clears the
 * request flag, gives back the flag that it cleared, and keeps the workflow and that flag on the row. The lock of the
 * read makes a trigger that sets the flag either come before the write, and the write gives the flag, or after it, and
 * the trigger finds no `running` row. The same write again, for a row that this workflow ended with this status, gives
 * the kept outcome and changes nothing.
 */
function settle(
    pool: Querier,
    op: string,
    indexRootId: string,
    workflowId: string,
    status: "completed" | "failed",
    set: string,
    values: readonly unknown[],
): ResultAsync<IndexRootProfileTerminalWrite, DbError> {
    return tryMutation(op, async () => {
        const { rows } = await pool.query<TerminalRow>({
            text: `WITH old AS (
                       SELECT index_root_id, requested FROM cortex_index_root_profiles
                       WHERE index_root_id = $1 AND workflow_id = $2 AND status = 'running'
                       FOR UPDATE
                   ), ended AS (
                       UPDATE cortex_index_root_profiles AS p SET ${set}, completed_at = clock_timestamp(), requested = false,
                              ended_by = $2, end_requested = old.requested
                       FROM old WHERE p.index_root_id = old.index_root_id
                       RETURNING old.requested, p.started_at, p.completed_at
                   )
                   SELECT requested, started_at, completed_at FROM ended
                   UNION ALL
                   SELECT end_requested, started_at, completed_at FROM cortex_index_root_profiles
                   WHERE index_root_id = $1 AND ended_by = $2 AND status = '${status}'`,
            values: [indexRootId, workflowId, ...values],
        });
        return terminalWriteOf(rows);
    });
}

/** Complete the attempt of `workflowId` with its result, or with none for an index root with no file to describe. See {@link settle}. */
export function completeIndexRootProfile(
    pool: Querier,
    indexRootId: string,
    workflowId: string,
    result: DataProfileResult | null,
): ResultAsync<IndexRootProfileTerminalWrite, DbError> {
    return settle(pool, "indexRootProfiles.complete", indexRootId, workflowId, "completed", "status = 'completed', error = NULL, result = $3::jsonb", [
        result === null ? null : storedJson(result),
    ]);
}

/**
 * Claim the row of an index root for the next attempt that a profile starts at its end: like {@link claimIndexRootProfile},
 * but only a row that the attempt `endedBy` ended. `workflowId` is the id of the next attempt, and it comes from
 * `endedBy` alone, thus the claim again of a step that DBOS runs again finds its own claim: a `running` row that names
 * `workflowId`. `ok(false)`: a trigger claimed the row, or a removal deleted it.
 */
export function reclaimIndexRootProfile(pool: Querier, indexRootId: string, workflowId: string, endedBy: string): ResultAsync<boolean, DbError> {
    return tryMutation("indexRootProfiles.reclaim", async () => {
        const { rows } = await pool.query<{ claimed: boolean }>({
            text: `WITH mine AS (
                       SELECT FROM cortex_index_root_profiles WHERE index_root_id = $1 AND workflow_id = $2 AND status = 'running'
                   ), claimed AS (
                       UPDATE cortex_index_root_profiles SET
                         status = 'running', error = NULL, started_at = clock_timestamp(), completed_at = NULL, workflow_id = $2, requested = false,
                         ended_by = NULL, end_requested = NULL
                       WHERE index_root_id = $1 AND status <> 'running' AND ended_by = $3
                       RETURNING 1
                   )
                   SELECT (EXISTS (SELECT FROM mine) OR EXISTS (SELECT FROM claimed)) AS claimed`,
            values: [indexRootId, workflowId, endedBy],
        });
        return rows[0]?.claimed ?? false;
    });
}

/** Fail the attempt of `workflowId` with a reason. The earlier result stays. See {@link settle}. */
export function failIndexRootProfile(
    pool: Querier,
    indexRootId: string,
    workflowId: string,
    error: string,
): ResultAsync<IndexRootProfileTerminalWrite, DbError> {
    return settle(pool, "indexRootProfiles.fail", indexRootId, workflowId, "failed", "status = 'failed', error = $3", [error]);
}

/**
 * Complete the profile of an index root with no file to describe, with no workflow and no result, and delete the notes
 * of the earlier profile, in one transaction. The items stay, because they follow the listing and not the profile. The
 * first statement takes a generation for the row and holds the lock of the row until the commit: it waits for a page of
 * a replace that holds the share lock of the row, and when that page commits, the second statement takes a new snapshot
 * and deletes the notes of that page. A replace of an earlier attempt that ends later writes nothing, and a replace
 * that a later claim starts waits for the commit, then takes a newer generation and keeps its notes, because nothing
 * deletes after the completion. A `running` row keeps its attempt and its notes: `ok(false)`.
 */
export function completeEmptyIndexRootProfile(pool: Querier & Connectable, indexRootId: string): ResultAsync<boolean, DbError> {
    return withTransaction(pool, "indexRootProfiles.completeEmpty", (client) =>
        tryMutation("indexRootProfiles.completeEmpty.complete", async () => {
            const { rows } = await client.query({
                text: `INSERT INTO cortex_index_root_profiles AS p (index_root_id, status, started_at, completed_at, notes_generation)
                       VALUES ($1, 'completed', clock_timestamp(), clock_timestamp(), nextval('cortex_notes_generation'))
                       ON CONFLICT (index_root_id) DO UPDATE SET
                         status = 'completed', error = NULL, started_at = EXCLUDED.started_at, completed_at = EXCLUDED.completed_at,
                         result = NULL, workflow_id = NULL, requested = false, ended_by = NULL, end_requested = NULL,
                         notes_generation = GREATEST(p.notes_generation, EXCLUDED.notes_generation)
                       WHERE p.status <> 'running'
                       RETURNING 1`,
                values: [indexRootId],
            });
            return rows.length > 0;
        }).andThen((completed) =>
            completed
                ? tryMutation("indexRootProfiles.completeEmpty.clear", async () => {
                      await client.query({ text: "DELETE FROM cortex_file_notes WHERE owner_id = $1 AND owner_kind = 'index_root'", values: [indexRootId] });
                      return true;
                  })
                : okAsync(false),
        ),
    );
}

/**
 * Write the facts of an index root as the result of its profile, in one statement, only when the row is still the one
 * that the caller saw. The caller reads the row, then reads the files for a long time with no lock, and `seen` is that
 * read, or `undefined` for no row. `completed_at` is the revision of the row: each terminal write and each write of
 * facts sets it. `ok(false)`: the statement wrote nothing, because the row is `running`, or a later write set another
 * revision, or a removal deleted the row. For `seen` `undefined`, the statement inserts the row, and it writes over a
 * row that appeared only when that row has no revision.
 *
 * A `failed` row keeps its status and its error, because the next profile starts from that status. Each other row
 * becomes `completed`. The write keeps the record of the attempt that ended the row, thus the replay of its terminal
 * write still gives the same flag and the same start. That replay gives the completion time of this write.
 */
export function updateIndexRootFacts(
    pool: Querier,
    indexRootId: string,
    seen: IndexRootProfile | undefined,
    result: DataProfileResult,
): ResultAsync<boolean, DbError> {
    const set = `result = $2::jsonb,
                 status = CASE WHEN p.status = 'failed' THEN p.status ELSE 'completed' END,
                 error = CASE WHEN p.status = 'failed' THEN p.error END,
                 started_at = COALESCE(p.started_at, clock_timestamp()),
                 completed_at = clock_timestamp()`;
    // `seen` holds its revision with milliseconds, and the column holds microseconds.
    const statement =
        seen === undefined
            ? {
                  text: `INSERT INTO cortex_index_root_profiles AS p (index_root_id, status, started_at, completed_at, result)
                         VALUES ($1, 'completed', clock_timestamp(), clock_timestamp(), $2::jsonb)
                         ON CONFLICT (index_root_id) DO UPDATE SET ${set}
                         WHERE p.status <> 'running' AND p.completed_at IS NULL`,
                  values: [indexRootId, storedJson(result)],
              }
            : {
                  text: `UPDATE cortex_index_root_profiles AS p SET ${set}
                         WHERE p.index_root_id = $1 AND p.status <> 'running'
                           AND date_trunc('milliseconds', p.completed_at) IS NOT DISTINCT FROM $3::timestamptz`,
                  values: [indexRootId, storedJson(result), seen.completedAt],
              };
    return tryMutation("indexRootProfiles.updateFacts", async () => {
        const { rowCount } = await pool.query(statement);
        return (rowCount ?? 0) > 0;
    });
}

/** The rows of the given index roots, in one statement, in the order of the index root id. A index root with no row is absent. */
export function readIndexRootProfiles(pool: Querier, indexRootIds: readonly string[]): ResultAsync<IndexRootProfile[], DbError> {
    if (indexRootIds.length === 0) return okAsync([]);
    return tryQuery("indexRootProfiles.read", async () => {
        const { rows } = await pool.query<ProfileRow>({
            text: `SELECT ${COLUMNS} FROM cortex_index_root_profiles WHERE index_root_id = ANY($1::text[]) ORDER BY index_root_id`,
            values: [[...indexRootIds]],
        });
        return rows.map(profileOf);
    });
}

/** A row of {@link readBoundedIndexRootProfiles}. */
export type BoundedIndexRootProfile = {
    readonly indexRootId: string;
    readonly status: IndexRootProfileLifecycleStatus;
    readonly error: string | null;
    /** ISO 8601. */
    readonly startedAt: string | null;
    /** ISO 8601. */
    readonly completedAt: string | null;
    /** Whether the row holds a result, within the bound of the read or past it. */
    readonly hasResult: boolean;
    /** The result of a row within the bound of the read, else `null`. */
    readonly result: DataProfileResult | null;
    /** The count of the files of the result, or `null` when the row holds no result. */
    readonly fileCount: number | null;
};

type BoundedRow = Omit<ProfileRow, "workflow_id" | "requested"> & {
    has_result: boolean;
    kept_files: number | null;
};

/**
 * The rows of the given index roots in one statement, in the order of the ids. A index root with no row is absent. Only the
 * first `fullResults` rows that hold a result give it. Each other row gives only the parts of its result that state
 * its file count, thus the bytes of the read stay bounded when the ids name many index roots.
 */
export function readBoundedIndexRootProfiles(
    pool: Querier,
    indexRootIds: readonly string[],
    fullResults: number,
): ResultAsync<BoundedIndexRootProfile[], DbError> {
    if (indexRootIds.length === 0) return okAsync([]);
    return tryQuery("indexRootProfiles.readBounded", async () => {
        const { rows } = await pool.query<BoundedRow>({
            text: `SELECT p.index_root_id, p.status, p.error, p.started_at, p.completed_at,
                          p.result IS NOT NULL AS has_result,
                          CASE WHEN count(*) FILTER (WHERE p.result IS NOT NULL) OVER (ORDER BY asked.ord) <= $2 THEN p.result END AS result,
                          p.result -> 'partition' -> 'keptFiles' AS kept_files
                   FROM (
                       SELECT index_root_id, min(ord) AS ord
                       FROM unnest($1::text[]) WITH ORDINALITY AS u(index_root_id, ord)
                       GROUP BY index_root_id
                   ) AS asked
                   JOIN cortex_index_root_profiles p ON p.index_root_id = asked.index_root_id
                   ORDER BY asked.ord`,
            values: [[...indexRootIds], fullResults],
        });
        return rows.map((row) => ({
            indexRootId: row.index_root_id,
            status: row.status,
            error: row.error,
            startedAt: row.started_at?.toISOString() ?? null,
            completedAt: row.completed_at?.toISOString() ?? null,
            hasResult: row.has_result,
            result: row.result,
            fileCount: row.kept_files,
        }));
    });
}

/** The most ids that {@link listIndexRootProfileIds} gives in one call. */
export const INDEX_ROOT_ID_PAGE_MAX = 1000;

/**
 * The ids of the index roots that have a profile row, after `after` (from the first id when `after` is `null`), in the
 * order of the key, at most `limit`, in one range of the key. The limit clamps to 1 to {@link INDEX_ROOT_ID_PAGE_MAX},
 * thus a page shorter than the clamped limit is the last page. An embedder calls it to find the index roots that it
 * removed. Each item, note, and download of an index root references its row, thus the rows are the whole answer.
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

/** Delete the rows of a set of index roots, in one statement, and give the count. An empty set sends no statement. */
export function deleteIndexRootProfiles(pool: Querier, indexRootIds: readonly string[]): ResultAsync<number, DbError> {
    if (indexRootIds.length === 0) return okAsync(0);
    return tryMutation("indexRootProfiles.delete", async () => {
        const { rowCount } = await pool.query({
            text: "DELETE FROM cortex_index_root_profiles WHERE index_root_id = ANY($1::text[])",
            values: [[...indexRootIds]],
        });
        return rowCount ?? 0;
    });
}

/**
 * Fail each `running` row whose workflow ended, or whose workflow does not exist and whose claim is older than the
 * grace, of one index root, or of each index root when `indexRootId` is absent. Gives the ids of the index roots that it failed.
 * An embedder runs it after the recovery of DBOS, and the trigger runs it for its index root before it sets the flag.
 * A late terminal write of the failed workflow then changes nothing, because the next claim names another workflow.
 */
export function reconcileOrphanedIndexRootProfiles(
    pool: Querier,
    indexRootId?: string,
    graceMs: number = INDEX_ROOT_PROFILE_CLAIM_GRACE_MS,
): ResultAsync<string[], DbError> {
    return tryMutation("indexRootProfiles.reconcileOrphaned", async () => {
        const { rows } = await pool.query<{ index_root_id: string }>({
            text: `UPDATE cortex_index_root_profiles AS p
                   SET status = 'failed', error = $3, completed_at = clock_timestamp(), requested = false
                   WHERE p.status = 'running' AND ($1::text IS NULL OR p.index_root_id = $1)
                     AND COALESCE(
                         (SELECT w.status <> ALL($4::text[]) FROM dbos.workflow_status w WHERE w.workflow_uuid = p.workflow_id),
                         p.started_at < clock_timestamp() - make_interval(secs => $2::double precision / 1000))
                   RETURNING p.index_root_id`,
            values: [indexRootId ?? null, graceMs, ORPHAN_ERROR, [...ACTIVE_WORKFLOW_STATUSES]],
        });
        return rows.map((row) => row.index_root_id).sort();
    });
}
