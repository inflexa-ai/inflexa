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

import { profileDatasetFileCount } from "../app/data-profile-view.js";
import type { DataProfileResult } from "../contracts/data-profile.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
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

/** Complete the attempt of `workflowId` with its result, or with none for an index root with no staged file. See {@link settle}. */
export function completeIndexRootProfile(
    pool: Querier,
    indexRootId: string,
    workflowId: string,
    result: DataProfileResult | null,
): ResultAsync<IndexRootProfileTerminalWrite, DbError> {
    return settle(pool, "indexRootProfiles.complete", indexRootId, workflowId, "completed", "status = 'completed', error = NULL, result = $3::jsonb", [
        result === null ? null : JSON.stringify(result),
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
 * Complete the profile of an index root with no staged file, with no workflow and no result, and delete the index rows of
 * the earlier profile, in one transaction. The first statement takes a generation for the row and holds the lock of the
 * row until the commit: it waits for a page of a replace that holds the share lock of the row, and when that page
 * commits, the second statement takes a new snapshot and deletes the row of that page. A replace of an earlier attempt
 * that ends later writes nothing, and a replace that a later claim starts waits for the commit, then takes a newer
 * generation and keeps its rows: no statement of the trigger deletes after the completion. A `running` row keeps its
 * attempt: `ok(false)`, the index rows stay, and the trigger sets its flag instead.
 */
export function completeEmptyIndexRootProfile(pool: Querier & Connectable, indexRootId: string): ResultAsync<boolean, DbError> {
    return withTransaction(pool, "indexRootProfiles.completeEmpty", (client) =>
        tryMutation("indexRootProfiles.completeEmpty.complete", async () => {
            const { rows } = await client.query({
                text: `INSERT INTO cortex_index_root_profiles AS p (index_root_id, status, started_at, completed_at, index_generation)
                       VALUES ($1, 'completed', clock_timestamp(), clock_timestamp(), nextval('cortex_file_index_generation'))
                       ON CONFLICT (index_root_id) DO UPDATE SET
                         status = 'completed', error = NULL, started_at = EXCLUDED.started_at, completed_at = EXCLUDED.completed_at,
                         result = NULL, workflow_id = NULL, requested = false, ended_by = NULL, end_requested = NULL,
                         index_generation = GREATEST(p.index_generation, EXCLUDED.index_generation)
                       WHERE p.status <> 'running'
                       RETURNING 1`,
                values: [indexRootId],
            });
            return rows.length > 0;
        }).andThen((completed) =>
            completed
                ? tryMutation("indexRootProfiles.completeEmpty.clear", async () => {
                      await client.query({ text: "DELETE FROM cortex_file_index WHERE index_root_id = $1", values: [indexRootId] });
                      return true;
                  })
                : okAsync(false),
        ),
    );
}

/**
 * Write the facts of an index root as the result of its profile, in one transaction on the locked row. `factsOf` gets
 * the result of that row, thus no other writer of the row comes between the read and the write. `factsOf` runs under
 * the lock: it is pure, synchronous, and short. Its throw rolls the transaction back and rejects the call.
 *
 * A `running` row stays as it is, and `factsOf` does not run: `ok(false)`. A `failed` row keeps its status and its
 * error, because the next profile starts from that status. Each other row, also a new one, becomes `completed`. The
 * write keeps the record of the attempt that ended the row, thus the replay of its terminal write still gives the same
 * flag and the same start. That replay gives the completion time of this write.
 */
export function updateIndexRootFacts(
    pool: Querier & Connectable,
    indexRootId: string,
    factsOf: (prior: DataProfileResult | null) => DataProfileResult,
): ResultAsync<boolean, DbError> {
    return withTransaction(pool, "indexRootProfiles.updateFacts", (client) =>
        tryMutation("indexRootProfiles.updateFacts.lock", async () => {
            // The conflict update changes no value. It locks and reads the row in the statement that makes sure of the
            // row, thus no delete comes between. A `running` row does not pass the WHERE, and the statement gives no row.
            const { rows } = await client.query<Pick<ProfileRow, "status" | "result">>({
                text: `INSERT INTO cortex_index_root_profiles AS p (index_root_id, status)
                       VALUES ($1, 'pending')
                       ON CONFLICT (index_root_id) DO UPDATE SET status = p.status
                       WHERE p.status <> 'running'
                       RETURNING p.status, p.result`,
                values: [indexRootId],
            });
            return rows[0];
        }).andThen((row) => {
            if (row === undefined) return okAsync(false);
            // Outside `tryMutation`: a throw of `factsOf` is not a failure of the store.
            const result = JSON.stringify(factsOf(row.result));
            const set =
                row.status === "failed"
                    ? "result = $2::jsonb"
                    : `result = $2::jsonb, status = 'completed', error = NULL,
                       started_at = COALESCE(started_at, clock_timestamp()), completed_at = clock_timestamp()`;
            return tryMutation("indexRootProfiles.updateFacts.write", async () => {
                await client.query({ text: `UPDATE cortex_index_root_profiles SET ${set} WHERE index_root_id = $1`, values: [indexRootId, result] });
                return true;
            });
        }),
    );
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
    /** The count of the files of the result, or `null` when the row holds no result or the result does not state it. */
    readonly fileCount: number | null;
};

type BoundedRow = Omit<ProfileRow, "workflow_id" | "requested"> & {
    has_result: boolean;
    kept_files: number | null;
    coverage_total: number | null;
    kind_counts: number[] | null;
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
                          p.result -> 'partition' -> 'keptFiles' AS kept_files,
                          p.result -> 'coverage' -> 'total' AS coverage_total,
                          jsonb_path_query_array(p.result, '$.kinds[*].count') AS kind_counts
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
            fileCount: row.has_result
                ? profileDatasetFileCount({
                      partition: row.kept_files === null ? undefined : { keptFiles: row.kept_files },
                      coverage: row.coverage_total === null ? undefined : { total: row.coverage_total },
                      kinds: row.kind_counts?.map((count) => ({ count })),
                  })
                : null,
        }));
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
