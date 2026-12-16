/**
 * The record of each staged file of a source: the rows of `cortex_source_files` (contract H6). An embedder writes them
 * in its own transactions, thus each accessor takes the querier of the caller and opens no transaction.
 *
 * A record with a hash names exactly the bytes at its path. The embedder clears the hash in a committed write before
 * it replaces or deletes the bytes, and it writes the new hash after the rename. The staged time comes from the
 * database clock, thus the reconcile of a step compares it with the start of the step in SQL, on one clock.
 *
 * Each accessor that takes a set of paths sends one statement for each page of at most {@link SOURCE_FILE_PAGE_PATHS}
 * paths, thus no statement grows with the count of the files of a source.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

export const SOURCE_FILE_PAGE_PATHS = 1000;

/** The most source ids that {@link listStoredSourceIds} gives in one call. */
export const STORED_SOURCE_ID_PAGE_MAX = 1000;

/** The most source ids in one statement of {@link deleteSourceFilesOfSources}. */
const DELETE_SOURCE_IDS_CHUNK = 500;

/** What a stage writes for one file: the path in the source, the version tag of the storage, the size, and the hash. */
export type StagedFile = {
    readonly path: string;
    readonly versionTag: string;
    readonly sizeBytes: number;
    /** The SHA-256 of the bytes, as 64 lowercase hex digits. */
    readonly sha256: string;
};

export type SourceFileRecord = {
    readonly path: string;
    readonly versionTag: string;
    readonly sizeBytes: number;
    /** `null`: the record names no bytes, for example during a replace of the file. */
    readonly sha256: string | null;
    /** ISO 8601. `null` exactly when `sha256` is. */
    readonly stagedAt: string | null;
};

/** A file of a source: the key of its record. */
export type SourceFileKey = { readonly sourceId: string; readonly path: string };

/** The hash and the size of a file that the reconcile of a step can record. */
export type StagedBeforeRecord = SourceFileKey & { readonly sizeBytes: number; readonly sha256: string };

function pagesOf<T>(items: readonly T[], size = SOURCE_FILE_PAGE_PATHS): T[][] {
    const pages: T[][] = [];
    for (let start = 0; start < items.length; start += size) pages.push(items.slice(start, start + size));
    return pages;
}

/** Run `run` for each page in order, and stop at the first error. */
function eachPage<T, R>(items: readonly T[], run: (page: T[]) => ResultAsync<R[], DbError>, size = SOURCE_FILE_PAGE_PATHS): ResultAsync<R[], DbError> {
    return pagesOf(items, size).reduce<ResultAsync<R[], DbError>>(
        (done, page) => done.andThen((rows) => run(page).map((more) => [...rows, ...more])),
        okAsync([]),
    );
}

function uniquePaths(paths: readonly string[]): string[] {
    return [...new Set(paths)];
}

/**
 * Write the records of a batch of staged files of a source: the version tag, the size, the hash, and the staged time
 * from `clock_timestamp()`. A path that has a record gets the new values. A path that the batch names twice keeps its
 * last entry, because one statement can change a row only once.
 */
export function writeSourceFiles(querier: Querier, sourceId: string, files: readonly StagedFile[]): ResultAsync<void, DbError> {
    const latest = [...new Map(files.map((file) => [file.path, file] as const)).values()];
    return eachPage(latest, (page) =>
        tryMutation("sourceFiles.write", async () => {
            await querier.query({
                text: `INSERT INTO cortex_source_files (source_id, path, version_tag, size_bytes, sha256, staged_at)
                       SELECT $1, f.path, f.version_tag, f.size_bytes, f.sha256, clock_timestamp()
                       FROM unnest($2::text[], $3::text[], $4::bigint[], $5::text[]) AS f(path, version_tag, size_bytes, sha256)
                       ON CONFLICT (source_id, path) DO UPDATE SET
                         version_tag = EXCLUDED.version_tag, size_bytes = EXCLUDED.size_bytes,
                         sha256 = EXCLUDED.sha256, staged_at = EXCLUDED.staged_at`,
                values: [
                    sourceId,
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

/** Clear the hash and the staged time of a set of paths of a source: their records then name no bytes. */
export function clearSourceFileHashes(querier: Querier, sourceId: string, paths: readonly string[]): ResultAsync<void, DbError> {
    return eachPage(uniquePaths(paths), (page) =>
        tryMutation("sourceFiles.clearHashes", async () => {
            await querier.query({
                text: "UPDATE cortex_source_files SET sha256 = NULL, staged_at = NULL WHERE source_id = $1 AND path = ANY($2::text[])",
                values: [sourceId, page],
            });
            return [];
        }),
    ).map(() => undefined);
}

/** Delete the records of a set of paths of a source. */
export function deleteSourceFiles(querier: Querier, sourceId: string, paths: readonly string[]): ResultAsync<void, DbError> {
    return eachPage(uniquePaths(paths), (page) =>
        tryMutation("sourceFiles.delete", async () => {
            await querier.query({ text: "DELETE FROM cortex_source_files WHERE source_id = $1 AND path = ANY($2::text[])", values: [sourceId, page] });
            return [];
        }),
    ).map(() => undefined);
}

/** Delete each record of a source, in one statement, and give the count of the records that it deleted. */
export function deleteSourceFilesOfSource(querier: Querier, sourceId: string): ResultAsync<number, DbError> {
    return tryMutation("sourceFiles.deleteSource", async () => {
        const { rowCount } = await querier.query({ text: "DELETE FROM cortex_source_files WHERE source_id = $1", values: [sourceId] });
        return rowCount ?? 0;
    });
}

/**
 * Delete each record of a set of sources, in one statement for each chunk of at most 500 ids, and give the count of
 * the records that it deleted. The statements run on the querier of the caller, thus a client in a transaction
 * deletes all the chunks or none. A pool commits each chunk alone.
 */
export function deleteSourceFilesOfSources(querier: Querier, sourceIds: readonly string[]): ResultAsync<number, DbError> {
    return eachPage(
        [...new Set(sourceIds)],
        (chunk) =>
            tryMutation("sourceFiles.deleteSources", async () => {
                const { rowCount } = await querier.query({ text: "DELETE FROM cortex_source_files WHERE source_id = ANY($1::text[])", values: [chunk] });
                return [rowCount ?? 0];
            }),
        DELETE_SOURCE_IDS_CHUNK,
    ).map((counts) => counts.reduce((sum, count) => sum + count, 0));
}

type RecordRow = { path: string; version_tag: string; size_bytes: string; sha256: string | null; staged_at: Date | null };

function recordOf(row: RecordRow): SourceFileRecord {
    return {
        path: row.path,
        versionTag: row.version_tag,
        sizeBytes: Number(row.size_bytes),
        sha256: row.sha256,
        stagedAt: row.staged_at?.toISOString() ?? null,
    };
}

/** The records of a set of paths of a source. A path with no record is absent. */
export function readSourceFiles(querier: Querier, sourceId: string, paths: readonly string[]): ResultAsync<SourceFileRecord[], DbError> {
    return eachPage(uniquePaths(paths), (page) =>
        tryQuery("sourceFiles.read", async () => {
            const { rows } = await querier.query<RecordRow>({
                text: "SELECT path, version_tag, size_bytes, sha256, staged_at FROM cortex_source_files WHERE source_id = $1 AND path = ANY($2::text[])",
                values: [sourceId, page],
            });
            return rows.map(recordOf);
        }),
    );
}

/**
 * The next page of the records of a source: at most {@link SOURCE_FILE_PAGE_PATHS} records with a path after `after`
 * (from the first path when `after` is `null`), in the byte order of the paths. The statement is one range scan of
 * the key. A page shorter than the limit is the last page.
 */
export function readSourceFilePage(querier: Querier, sourceId: string, after: string | null): ResultAsync<SourceFileRecord[], DbError> {
    return tryQuery("sourceFiles.readPage", async () => {
        const { rows } = await querier.query<RecordRow>({
            text: `SELECT path, version_tag, size_bytes, sha256, staged_at FROM cortex_source_files
                   WHERE source_id = $1 AND path > $2 ORDER BY path LIMIT $3`,
            // The check of the table refuses an empty path, and `''` sorts before each other text, thus `''` starts at the first path.
            values: [sourceId, after ?? "", SOURCE_FILE_PAGE_PATHS],
        });
        return rows.map(recordOf);
    });
}

/**
 * The distinct source ids that `cortex_source_files` or `cortex_source_profiles` holds, after `after` (from the first
 * id when `after` is `null`), in the order of the key, at most `limit`. The limit clamps to 1 to
 * {@link STORED_SOURCE_ID_PAGE_MAX}, thus a page shorter than the clamped limit is the last page.
 *
 * The ids of the files come from a loose scan of the key: each step of the recursive query reads the first key past
 * the id before it, thus the statement reads one index entry for each source, not each record of a source.
 */
export function listStoredSourceIds(querier: Querier, after: string | null, limit: number): ResultAsync<string[], DbError> {
    return tryQuery("sourceFiles.listStoredSourceIds", async () => {
        const { rows } = await querier.query<{ source_id: string }>({
            text: `WITH RECURSIVE files(source_id) AS (
                       (SELECT source_id FROM cortex_source_files WHERE source_id > $1 ORDER BY source_id LIMIT 1)
                       UNION ALL
                       SELECT (SELECT f.source_id FROM cortex_source_files f
                               WHERE f.source_id > files.source_id ORDER BY f.source_id LIMIT 1)
                       FROM files WHERE files.source_id IS NOT NULL
                   )
                   SELECT source_id FROM (
                       (SELECT source_id FROM files WHERE source_id IS NOT NULL LIMIT $2)
                       UNION
                       (SELECT source_id FROM cortex_source_profiles WHERE source_id > $1 ORDER BY source_id LIMIT $2)
                   ) AS ids
                   ORDER BY source_id LIMIT $2`,
            // The checks of the tables refuse an empty id, and `''` sorts before each other text, thus `''` starts at the first id.
            values: [after ?? "", Math.min(Math.max(Math.trunc(limit), 1), STORED_SOURCE_ID_PAGE_MAX)],
        });
        return rows.map((row) => row.source_id);
    });
}

/** The records of a source that name bytes: their count, the sum of their sizes, and a digest of their paths and hashes. */
export type SourceFilesSummary = { readonly count: number; readonly totalBytes: number; readonly digest: string };

/**
 * The summary of the records of a source that name bytes, in one statement with one row. The digest sums a 64-bit hash
 * of each record, thus it needs no order and no memory that grows with the records.
 *
 * The cost is linear in the records of the source, and no bound applies: the statement reads and hashes each record of
 * the source. On PostgreSQL 18 it took 55 ms with a cold cache and 63 ms with a warm cache for a source of 1,000,000
 * records (180 MB, a parallel scan of the table), and 20 ms cold and 2.5 ms warm for a source of 3,125 records.
 */
export function summarizeSourceFiles(querier: Querier, sourceId: string): ResultAsync<SourceFilesSummary, DbError> {
    return tryQuery("sourceFiles.summarize", async () => {
        const { rows } = await querier.query<{ count: string; total_bytes: string; digest: string }>({
            text: `SELECT s.count::text AS count, s.total_bytes::text AS total_bytes,
                          encode(sha256(convert_to(s.count::text || ':' || s.hash_sum::text, 'UTF8')), 'hex') AS digest
                   FROM (SELECT count(*) AS count, coalesce(sum(size_bytes), 0) AS total_bytes,
                                coalesce(sum(hashtextextended(path || E'\\n' || sha256, 0)::numeric), 0) AS hash_sum
                         FROM cortex_source_files WHERE source_id = $1 AND sha256 IS NOT NULL) AS s`,
            values: [sourceId],
        });
        const row = rows[0];
        if (row === undefined) throw new Error("an aggregate gives one row");
        return { count: Number(row.count), totalBytes: Number(row.total_bytes), digest: row.digest };
    });
}

/**
 * The hash and the size of each file whose record has a hash that was staged before the start of a step, for the
 * reconcile of that step. The files can belong to different sources, and one statement reads each page of at most
 * {@link SOURCE_FILE_PAGE_PATHS} files: one lookup of the key for each file. The statement reads the start from the row
 * of the step, thus the compare runs on the database clock and no time passes through the host. A file with no record,
 * with no hash, or staged at or after the start is absent, and the reconcile drops its edge. A step with no row, or
 * with no start, gives no record.
 */
export function readSourceFilesStagedBefore(
    querier: Querier,
    files: readonly SourceFileKey[],
    step: { readonly runId: string; readonly stepId: string },
): ResultAsync<StagedBeforeRecord[], DbError> {
    const unique = [...new Map(files.map((file) => [`${file.sourceId}/${file.path}`, file] as const)).values()];
    return eachPage(unique, (page) =>
        tryQuery("sourceFiles.readStagedBefore", async () => {
            const { rows } = await querier.query<{ source_id: string; path: string; size_bytes: string; sha256: string }>({
                text: `SELECT f.source_id, f.path, f.size_bytes, f.sha256
                       FROM unnest($1::text[], $2::text[]) AS k(source_id, path)
                       JOIN cortex_source_files f ON f.source_id = k.source_id AND f.path = k.path
                       WHERE f.sha256 IS NOT NULL
                         AND f.staged_at < (SELECT started_at::timestamptz FROM cortex_step_executions WHERE run_id = $3 AND step_id = $4)`,
                values: [page.map((file) => file.sourceId), page.map((file) => file.path), step.runId, step.stepId],
            });
            return rows.map((row) => ({ sourceId: row.source_id, path: row.path, sizeBytes: Number(row.size_bytes), sha256: row.sha256 }));
        }),
    );
}
