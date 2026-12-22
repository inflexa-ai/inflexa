/**
 * The record of each staged file of an index root: the rows of `cortex_index_root_files` (contract H6). An embedder writes them
 * in its own transactions, thus each accessor takes the querier of the caller and opens no transaction.
 *
 * A record with a hash names exactly the bytes at its path. The embedder clears the hash in a committed write before
 * it replaces or deletes the bytes, and it writes the new hash after the rename. The staged time comes from the
 * database clock, thus the reconcile of a step compares it with the start of the step in SQL, on one clock.
 *
 * Each accessor that takes a set of paths sends one statement for each page of at most {@link INDEX_ROOT_FILE_PAGE_PATHS}
 * paths, thus no statement grows with the count of the files of an index root.
 *
 * Each delete takes the advisory lock of its index root, which `writeDownloads` also takes. A delete removes the ledger
 * rows by the cascade, in an order that the writer of the ledger does not control, and without the lock the two
 * deadlock. A transaction of a caller holds these locks until its end.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

export const INDEX_ROOT_FILE_PAGE_PATHS = 1000;

/** The first key of the advisory lock of an index root, which each writer of the download ledger and each delete of records holds. */
export const LEDGER_LOCK_SPACE = 5_220_931;

// The lock is a condition of the delete, not a statement before it, because a pool commits each statement alone. The
// subquery has no column of the table, thus Postgres runs it before the delete reads its first row.
const INDEX_ROOT_LOCKED = `(SELECT pg_advisory_xact_lock(${LEDGER_LOCK_SPACE}, hashtext($1))) IS NOT NULL`;
// The keys are in the order of `writeDownloads`, or a delete and a write of the same index roots deadlock.
const INDEX_ROOTS_LOCKED = `(SELECT count(pg_advisory_xact_lock(${LEDGER_LOCK_SPACE}, k.key))
                             FROM (SELECT DISTINCT hashtext(r.id) AS key FROM unnest($1::text[]) AS r(id) ORDER BY key) AS k) IS NOT NULL`;

/** The most index root ids that {@link listStoredIndexRootIds} gives in one call. */
export const STORED_INDEX_ROOT_ID_PAGE_MAX = 1000;

/** The most index root ids in one statement of {@link deleteIndexRootFilesOfIndexRoots}. */
const DELETE_INDEX_ROOT_IDS_CHUNK = 500;

/** What a stage writes for one file: the path in the index root, the version tag of the storage, the size, and the hash. */
export type StagedFile = {
    readonly path: string;
    readonly versionTag: string;
    readonly sizeBytes: number;
    /** The SHA-256 of the bytes, as 64 lowercase hex digits. */
    readonly sha256: string;
};

export type IndexRootFileRecord = {
    readonly path: string;
    readonly versionTag: string;
    readonly sizeBytes: number;
    /** `null`: the record names no bytes, for example during a replace of the file. */
    readonly sha256: string | null;
    /** ISO 8601. `null` exactly when `sha256` is. */
    readonly stagedAt: string | null;
};

/** A file of an index root: the key of its record. */
export type IndexRootFileKey = { readonly indexRootId: string; readonly path: string };

/** The hash and the size of a file that the reconcile of a step can record. */
export type StagedBeforeRecord = IndexRootFileKey & { readonly sizeBytes: number; readonly sha256: string };

function pagesOf<T>(items: readonly T[], size = INDEX_ROOT_FILE_PAGE_PATHS): T[][] {
    const pages: T[][] = [];
    for (let start = 0; start < items.length; start += size) pages.push(items.slice(start, start + size));
    return pages;
}

/** Run `run` for each page in order, and stop at the first error. */
export function eachPage<T, R>(
    items: readonly T[],
    run: (page: T[]) => ResultAsync<R[], DbError>,
    size = INDEX_ROOT_FILE_PAGE_PATHS,
): ResultAsync<R[], DbError> {
    return pagesOf(items, size).reduce<ResultAsync<R[], DbError>>(
        (done, page) => done.andThen((rows) => run(page).map((more) => [...rows, ...more])),
        okAsync([]),
    );
}

function uniquePaths(paths: readonly string[]): string[] {
    return [...new Set(paths)];
}

/**
 * Write the records of a batch of staged files of an index root: the version tag, the size, the hash, and the staged time
 * from `clock_timestamp()`. A path that has a record gets the new values. A path that the batch names twice keeps its
 * last entry, because one statement can change a row only once.
 */
export function writeIndexRootFiles(querier: Querier, indexRootId: string, files: readonly StagedFile[]): ResultAsync<void, DbError> {
    const latest = [...new Map(files.map((file) => [file.path, file] as const)).values()];
    return eachPage(latest, (page) =>
        tryMutation("indexRootFiles.write", async () => {
            await querier.query({
                text: `INSERT INTO cortex_index_root_files (index_root_id, path, version_tag, size_bytes, sha256, staged_at)
                       SELECT $1, f.path, f.version_tag, f.size_bytes, f.sha256, clock_timestamp()
                       FROM unnest($2::text[], $3::text[], $4::bigint[], $5::text[]) AS f(path, version_tag, size_bytes, sha256)
                       ON CONFLICT (index_root_id, path) DO UPDATE SET
                         version_tag = EXCLUDED.version_tag, size_bytes = EXCLUDED.size_bytes,
                         sha256 = EXCLUDED.sha256, staged_at = EXCLUDED.staged_at`,
                values: [
                    indexRootId,
                    page.map((file) => file.path),
                    page.map((file) => file.versionTag),
                    page.map((file) => file.sizeBytes),
                    page.map((file) => file.sha256),
                ],
            });
            return [];
        }),
    ).map(() => undefined);
}

/** Clear the hash and the staged time of a set of paths of an index root: their records then name no bytes. */
export function clearIndexRootFileHashes(querier: Querier, indexRootId: string, paths: readonly string[]): ResultAsync<void, DbError> {
    return eachPage(uniquePaths(paths), (page) =>
        tryMutation("indexRootFiles.clearHashes", async () => {
            await querier.query({
                text: "UPDATE cortex_index_root_files SET sha256 = NULL, staged_at = NULL WHERE index_root_id = $1 AND path = ANY($2::text[])",
                values: [indexRootId, page],
            });
            return [];
        }),
    ).map(() => undefined);
}

/** Delete the records of a set of paths of an index root. */
export function deleteIndexRootFiles(querier: Querier, indexRootId: string, paths: readonly string[]): ResultAsync<void, DbError> {
    return eachPage(uniquePaths(paths), (page) =>
        tryMutation("indexRootFiles.delete", async () => {
            await querier.query({
                text: `DELETE FROM cortex_index_root_files WHERE index_root_id = $1 AND path = ANY($2::text[]) AND ${INDEX_ROOT_LOCKED}`,
                values: [indexRootId, page],
            });
            return [];
        }),
    ).map(() => undefined);
}

/** Delete each record of an index root, in one statement, and give the count of the records that it deleted. */
export function deleteIndexRootFilesOfIndexRoot(querier: Querier, indexRootId: string): ResultAsync<number, DbError> {
    return tryMutation("indexRootFiles.deleteIndexRoot", async () => {
        const { rowCount } = await querier.query({
            text: `DELETE FROM cortex_index_root_files WHERE index_root_id = $1 AND ${INDEX_ROOT_LOCKED}`,
            values: [indexRootId],
        });
        return rowCount ?? 0;
    });
}

/**
 * Delete each record of a set of index roots, in one statement for each chunk of at most 500 ids, and give the count of
 * the records that it deleted. The statements run on the querier of the caller, thus a client in a transaction
 * deletes all the chunks or none. A pool commits each chunk alone.
 */
export function deleteIndexRootFilesOfIndexRoots(querier: Querier, indexRootIds: readonly string[]): ResultAsync<number, DbError> {
    return eachPage(
        [...new Set(indexRootIds)],
        (chunk) =>
            tryMutation("indexRootFiles.deleteIndexRoots", async () => {
                const { rowCount } = await querier.query({
                    text: `DELETE FROM cortex_index_root_files WHERE index_root_id = ANY($1::text[]) AND ${INDEX_ROOTS_LOCKED}`,
                    values: [chunk],
                });
                return [rowCount ?? 0];
            }),
        DELETE_INDEX_ROOT_IDS_CHUNK,
    ).map((counts) => counts.reduce((sum, count) => sum + count, 0));
}

type RecordRow = { path: string; version_tag: string; size_bytes: string; sha256: string | null; staged_at: Date | null };

function recordOf(row: RecordRow): IndexRootFileRecord {
    return {
        path: row.path,
        versionTag: row.version_tag,
        sizeBytes: Number(row.size_bytes),
        sha256: row.sha256,
        stagedAt: row.staged_at?.toISOString() ?? null,
    };
}

/** The records of a set of paths of an index root. A path with no record is absent. */
export function readIndexRootFiles(querier: Querier, indexRootId: string, paths: readonly string[]): ResultAsync<IndexRootFileRecord[], DbError> {
    return eachPage(uniquePaths(paths), (page) =>
        tryQuery("indexRootFiles.read", async () => {
            const { rows } = await querier.query<RecordRow>({
                text: "SELECT path, version_tag, size_bytes, sha256, staged_at FROM cortex_index_root_files WHERE index_root_id = $1 AND path = ANY($2::text[])",
                values: [indexRootId, page],
            });
            return rows.map(recordOf);
        }),
    );
}

/**
 * The next page of the records of an index root: at most {@link INDEX_ROOT_FILE_PAGE_PATHS} records with a path after `after`
 * (from the first path when `after` is `null`), in the byte order of the paths. The statement is one range scan of
 * the key. A page shorter than the limit is the last page.
 */
export function readIndexRootFilePage(querier: Querier, indexRootId: string, after: string | null): ResultAsync<IndexRootFileRecord[], DbError> {
    return tryQuery("indexRootFiles.readPage", async () => {
        const { rows } = await querier.query<RecordRow>({
            text: `SELECT path, version_tag, size_bytes, sha256, staged_at FROM cortex_index_root_files
                   WHERE index_root_id = $1 AND path > $2 ORDER BY path LIMIT $3`,
            // The check of the table refuses an empty path, and `''` sorts before each other text, thus `''` starts at the first path.
            values: [indexRootId, after ?? "", INDEX_ROOT_FILE_PAGE_PATHS],
        });
        return rows.map(recordOf);
    });
}

/**
 * The distinct index root ids that `cortex_index_root_files` or `cortex_index_root_profiles` holds, after `after` (from the first
 * id when `after` is `null`), in the order of the key, at most `limit`. The limit clamps to 1 to
 * {@link STORED_INDEX_ROOT_ID_PAGE_MAX}, thus a page shorter than the clamped limit is the last page.
 *
 * The ids of the files come from a loose scan of the key: each step of the recursive query reads the first key past
 * the id before it, thus the statement reads one index entry for each index root, not each record of an index root.
 */
export function listStoredIndexRootIds(querier: Querier, after: string | null, limit: number): ResultAsync<string[], DbError> {
    return tryQuery("indexRootFiles.listStoredIndexRootIds", async () => {
        const { rows } = await querier.query<{ index_root_id: string }>({
            text: `WITH RECURSIVE files(index_root_id) AS (
                       (SELECT index_root_id FROM cortex_index_root_files WHERE index_root_id > $1 ORDER BY index_root_id LIMIT 1)
                       UNION ALL
                       SELECT (SELECT f.index_root_id FROM cortex_index_root_files f
                               WHERE f.index_root_id > files.index_root_id ORDER BY f.index_root_id LIMIT 1)
                       FROM files WHERE files.index_root_id IS NOT NULL
                   )
                   SELECT index_root_id FROM (
                       (SELECT index_root_id FROM files WHERE index_root_id IS NOT NULL LIMIT $2)
                       UNION
                       (SELECT index_root_id FROM cortex_index_root_profiles WHERE index_root_id > $1 ORDER BY index_root_id LIMIT $2)
                   ) AS ids
                   ORDER BY index_root_id LIMIT $2`,
            // The checks of the tables refuse an empty id, and `''` sorts before each other text, thus `''` starts at the first id.
            values: [after ?? "", Math.min(Math.max(Math.trunc(limit), 1), STORED_INDEX_ROOT_ID_PAGE_MAX)],
        });
        return rows.map((row) => row.index_root_id);
    });
}

/** The records of an index root that name bytes: their count, the sum of their sizes, and a digest of their paths and hashes. */
export type IndexRootFilesSummary = { readonly count: number; readonly totalBytes: number; readonly digest: string };

/**
 * The summary of the records of an index root that name bytes, in one statement with one row. The digest sums a 64-bit hash
 * of each record, thus it needs no order and no memory that grows with the records.
 *
 * The cost is linear in the records of the index root, and no bound applies: the statement reads and hashes each record of
 * the index root. On PostgreSQL 18 it took 55 ms with a cold cache and 63 ms with a warm cache for an index root of 1,000,000
 * records (180 MB, a parallel scan of the table), and 20 ms cold and 2.5 ms warm for an index root of 3,125 records.
 */
export function summarizeIndexRootFiles(querier: Querier, indexRootId: string): ResultAsync<IndexRootFilesSummary, DbError> {
    return tryQuery("indexRootFiles.summarize", async () => {
        const { rows } = await querier.query<{ count: string; total_bytes: string; digest: string }>({
            text: `SELECT s.count::text AS count, s.total_bytes::text AS total_bytes,
                          encode(sha256(convert_to(s.count::text || ':' || s.hash_sum::text, 'UTF8')), 'hex') AS digest
                   FROM (SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS total_bytes,
                                coalesce(sum(hashtextextended(path || E'\\n' || sha256, 0)::numeric), 0) AS hash_sum
                         FROM cortex_index_root_files WHERE index_root_id = $1 AND sha256 IS NOT NULL) AS s`,
            values: [indexRootId],
        });
        const row = rows[0];
        if (row === undefined) throw new Error("an aggregate gives one row");
        return { count: Number(row.count), totalBytes: Number(row.total_bytes), digest: row.digest };
    });
}

/**
 * The hash and the size of each file whose record has a hash that was staged before the start of a step, for the
 * reconcile of that step. The files can belong to different index roots, and one statement reads each page of at most
 * {@link INDEX_ROOT_FILE_PAGE_PATHS} files: one lookup of the key for each file. The statement reads the start from the row
 * of the step, thus the compare runs on the database clock and no time passes through the host. A file with no record,
 * with no hash, or staged at or after the start is absent, and the reconcile drops its edge. A step with no row, or
 * with no start, gives no record.
 */
export function readIndexRootFilesStagedBefore(
    querier: Querier,
    files: readonly IndexRootFileKey[],
    step: { readonly runId: string; readonly stepId: string },
): ResultAsync<StagedBeforeRecord[], DbError> {
    const unique = [...new Map(files.map((file) => [`${file.indexRootId}/${file.path}`, file] as const)).values()];
    return eachPage(unique, (page) =>
        tryQuery("indexRootFiles.readStagedBefore", async () => {
            const { rows } = await querier.query<{ index_root_id: string; path: string; size_bytes: string; sha256: string }>({
                text: `SELECT f.index_root_id, f.path, f.size_bytes, f.sha256
                       FROM unnest($1::text[], $2::text[]) AS k(index_root_id, path)
                       JOIN cortex_index_root_files f ON f.index_root_id = k.index_root_id AND f.path = k.path
                       WHERE f.sha256 IS NOT NULL
                         AND f.staged_at < (SELECT started_at::timestamptz FROM cortex_step_executions WHERE run_id = $3 AND step_id = $4)`,
                values: [page.map((file) => file.indexRootId), page.map((file) => file.path), step.runId, step.stepId],
            });
            return rows.map((row) => ({ indexRootId: row.index_root_id, path: row.path, sizeBytes: Number(row.size_bytes), sha256: row.sha256 }));
        }),
    );
}
