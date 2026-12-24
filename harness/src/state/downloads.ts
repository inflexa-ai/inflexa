/**
 * The download ledger: the rows of `cortex_downloads`, one for each downloaded file, with its source, the version that
 * the host gave after the placement, and the key of its request. A row goes with the profile row of its index root. No
 * item is its parent, thus it stays when its file becomes a member of a dataset.
 *
 * A row speaks for its file only while the file has the version of the row. A read gives the version of the row, and
 * the caller compares it with the version now, from a listing, a stat, or an item.
 *
 * Each read of a set of files goes in pages of at most {@link ITEM_PAGE_ROWS} files. The write is one transaction: a
 * lock of its index roots, a delete for each page of requests, and an insert for each page of files. Each delete of
 * the ledger takes the same lock of its index root, or a delete and a write of the same files deadlock.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { DownloadSourceSchema, type DownloadSource } from "../downloads/source.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";
import { eachPage, isItemPath, ITEM_PAGE_ROWS, sumOf } from "./items.js";

/** The first key of the advisory lock of an index root, which each writer and each delete of the ledger holds. */
export const LEDGER_LOCK_SPACE = 5_220_931;

/** What the ledger records of one downloaded file. */
export type DownloadRow = {
    readonly indexRootId: string;
    readonly path: string;
    /** The version that the host gave for the file after the placement. */
    readonly version: string;
    readonly sizeBytes: number;
    readonly requestKey: string;
    /** The path, in the index root, of the file or of the folder that the request gave. */
    readonly requestPath: string;
    /** The count of the files of the request, also of a file that has no row. */
    readonly requestFiles: number;
    readonly source: DownloadSource;
    readonly analysisId: string;
    /** Why the project needs the file. The write does not clean it, thus the caller gives the clean text. */
    readonly reason: string;
};

/** A request that has a row for each of its files, with each file at the version of its row. */
export type CompleteDownload = {
    readonly indexRootId: string;
    readonly requestPath: string;
    /** In the order of the paths. */
    readonly files: { readonly path: string; readonly version: string; readonly sizeBytes: number }[];
};

/** A file of an index root. */
export type ProjectFile = { readonly indexRootId: string; readonly path: string };

export type DownloadedFile = ProjectFile & {
    /** The version of the row. The file can have another one now. */
    readonly version: string;
    readonly sizeBytes: number;
    readonly source: DownloadSource;
    /** ISO 8601, from the database clock. */
    readonly downloadedAt: string;
    readonly reason: string | null;
};

/**
 * The statements before the rows of a write: the lock of the index roots, the profile row of each root that has none,
 * and a share of the lock of each profile row. A removal of a root locks its profile row and then deletes its rows,
 * thus it cannot deadlock with a write that holds that row first.
 */
function holdRoots(client: TransactionQuerier, indexRootIds: readonly string[]): ResultAsync<void, DbError> {
    return tryMutation("downloads.lock", async () => {
        await client.query({
            // The keys are taken in one order, thus two batches cannot each hold the lock that the other wants.
            text: `SELECT pg_advisory_xact_lock($1, k.key)
                   FROM (SELECT DISTINCT hashtext(r.id) AS key FROM unnest($2::text[]) AS r(id) ORDER BY key) AS k`,
            values: [LEDGER_LOCK_SPACE, indexRootIds],
        });
        await client.query({
            text: `INSERT INTO cortex_index_root_profiles (index_root_id, status)
                   SELECT r.id, 'pending' FROM unnest($1::text[]) AS r(id) ORDER BY r.id
                   ON CONFLICT (index_root_id) DO NOTHING`,
            values: [indexRootIds],
        });
        await client.query({
            text: "SELECT FROM cortex_index_root_profiles WHERE index_root_id = ANY($1::text[]) ORDER BY index_root_id FOR KEY SHARE",
            values: [indexRootIds],
        });
    });
}

/**
 * Write the rows of a set of downloaded files, and make the profile row of an index root that has none. The batch
 * replaces each request that it names (an index root, a key, and a path), thus it must hold each file of that request:
 * a row of the request that the batch does not name goes. A file that has a row gets the new values, and a file that
 * the batch names twice keeps its last entry. A file whose path breaks the rule of the table gets no row.
 *
 * The batch goes in as a whole or not at all: a failure or a stop leaves the rows that were there. The writes of one
 * index root go one at a time, thus two writes of one request leave the rows of the later one. The lock is not on the
 * request, because a write can take the file of a different request, and two such writes then deadlock.
 */
export function writeDownloads(pool: Connectable, rows: readonly DownloadRow[]): ResultAsync<void, DbError> {
    const accepted = rows.filter((row) => isItemPath(row.path));
    // The files are in one order over all the pages, thus two writes lock the rows of the ledger in one order.
    const latest = [...new Map(accepted.map((row) => [`${row.indexRootId}/${row.path}`, row] as const))]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([, row]) => row);
    const requests = [...new Map(rows.map((row) => [JSON.stringify([row.indexRootId, row.requestKey, row.requestPath]), row] as const)).values()];
    const indexRootIds = [...new Set(rows.map((row) => row.indexRootId))];
    if (rows.length === 0) return okAsync(undefined);

    return withTransaction(pool, "downloads.write", (client) => {
        // Each delete runs before the first insert: a delete after a page would remove rows of the same batch.
        const replace = (): ResultAsync<unknown, DbError> =>
            eachPage(requests, (page) =>
                tryMutation("downloads.replace", async () => {
                    await client.query({
                        text: `DELETE FROM cortex_downloads d
                               USING unnest($1::text[], $2::text[], $3::text[]) AS r(index_root_id, request_key, request_path)
                               WHERE md5(d.request_key) = md5(r.request_key) AND d.request_key = r.request_key
                                 AND d.index_root_id = r.index_root_id AND d.request_path = r.request_path`,
                        values: [page.map((row) => row.indexRootId), page.map((row) => row.requestKey), page.map((row) => row.requestPath)],
                    });
                }),
            );
        const insert = (page: DownloadRow[]): ResultAsync<void, DbError> =>
            tryMutation("downloads.write", async () => {
                await client.query({
                    text: `INSERT INTO cortex_downloads
                             (index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id, reason)
                           SELECT r.index_root_id, r.path, r.version, r.size_bytes, r.request_key, r.request_path, r.request_files,
                                  r.source::jsonb, r.analysis_id, r.reason
                           FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::int[], $8::text[], $9::text[], $10::text[])
                                  AS r(index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id, reason)
                           ON CONFLICT (index_root_id, path) DO UPDATE SET
                             version = EXCLUDED.version, size_bytes = EXCLUDED.size_bytes, request_key = EXCLUDED.request_key,
                             request_path = EXCLUDED.request_path, request_files = EXCLUDED.request_files, source = EXCLUDED.source,
                             analysis_id = EXCLUDED.analysis_id, reason = EXCLUDED.reason, downloaded_at = EXCLUDED.downloaded_at`,
                    values: [
                        page.map((row) => row.indexRootId),
                        page.map((row) => row.path),
                        page.map((row) => row.version),
                        page.map((row) => row.sizeBytes),
                        page.map((row) => row.requestKey),
                        page.map((row) => row.requestPath),
                        page.map((row) => row.requestFiles),
                        page.map((row) => JSON.stringify(row.source)),
                        page.map((row) => row.analysisId),
                        page.map((row) => row.reason),
                    ],
                });
            });
        return holdRoots(client, indexRootIds)
            .andThen(replace)
            .andThen(() => eachPage(latest, insert))
            .map(() => undefined);
    });
}

type ChosenRequest = { index_root_id: string; request_path: string; request_files: number };

async function filesOfRequests(q: Querier, chosen: readonly ChosenRequest[], requestKey: string): Promise<CompleteDownload[]> {
    const downloads = new Map<string, CompleteDownload>(
        chosen.map((row) => [row.index_root_id, { indexRootId: row.index_root_id, requestPath: row.request_path, files: [] }] as const),
    );
    // The check of the table refuses an empty index root id and an empty path, thus `''` starts at the first row.
    let after = { indexRootId: "", path: "" };
    for (;;) {
        const { rows } = await q.query<{ index_root_id: string; path: string; version: string; size_bytes: string }>({
            text: `SELECT d.index_root_id, d.path, d.version, d.size_bytes::text AS size_bytes FROM cortex_downloads d
                   WHERE md5(d.request_key) = md5($4) AND d.request_key = $4 AND (d.index_root_id, d.path) > ($5, $6)
                     AND (d.index_root_id, d.request_path, d.request_files) IN (SELECT * FROM unnest($1::text[], $2::text[], $3::int[]))
                   ORDER BY d.index_root_id, d.path LIMIT ${ITEM_PAGE_ROWS}`,
            values: [
                chosen.map((row) => row.index_root_id),
                chosen.map((row) => row.request_path),
                chosen.map((row) => row.request_files),
                requestKey,
                after.indexRootId,
                after.path,
            ],
        });
        for (const row of rows) downloads.get(row.index_root_id)?.files.push({ path: row.path, version: row.version, sizeBytes: Number(row.size_bytes) });
        const last = rows.at(-1);
        // A delete after the choice leaves a part of a request, which is not complete.
        if (rows.length < ITEM_PAGE_ROWS || last === undefined) {
            return chosen.flatMap((row) => {
                const download = downloads.get(row.index_root_id);
                return download?.files.length === row.request_files ? [download] : [];
            });
        }
        after = { indexRootId: last.index_root_id, path: last.path };
    }
}

/**
 * The newest complete request of each index root of the list, in the order of the list, with each file of it. A request
 * is complete when the count of its rows is the count of its files. The rows of one request have one index root, one
 * request path, and one count, thus a download of the same request to another folder, or with another count of files,
 * is a group of its own and hides no complete one.
 *
 * The caller asks the host for the versions of the files now, and takes no request with a changed one. The cost is
 * linear in the rows of the request key.
 */
export function findDownloads(q: Querier, indexRootIds: readonly string[], requestKey: string): ResultAsync<CompleteDownload[], DbError> {
    if (indexRootIds.length === 0) return okAsync([]);
    return tryQuery("downloads.find", async () => {
        const { rows } = await q.query<ChosenRequest>({
            text: `SELECT DISTINCT ON (array_position($1::text[], index_root_id)) index_root_id, request_path, request_files
                   FROM (SELECT index_root_id, request_path, request_files, max(downloaded_at) AS newest
                         FROM cortex_downloads
                         WHERE md5(request_key) = md5($2) AND request_key = $2 AND index_root_id = ANY($1::text[])
                         GROUP BY index_root_id, request_path, request_files
                         HAVING count(*) = request_files) AS complete
                   ORDER BY array_position($1::text[], index_root_id), newest DESC, request_path`,
            values: [indexRootIds, requestKey],
        });
        return rows.length === 0 ? [] : filesOfRequests(q, rows, requestKey);
    });
}

/**
 * The row of each file of the list that has one, whatever its version, and one row for a file that the list names two
 * times. The caller compares `version` with the version of the file now. The host lists a whole folder to give one
 * version, thus a caller asks it only for a file with a row.
 */
export function readDownloadSources(q: Querier, files: readonly ProjectFile[]): ResultAsync<DownloadedFile[], DbError> {
    const unique = [...new Map(files.map((file) => [JSON.stringify([file.indexRootId, file.path]), file] as const)).values()];
    return eachPage(unique, (page) =>
        tryQuery("downloads.readSources", async () => {
            const { rows } = await q.query<{
                index_root_id: string;
                path: string;
                version: string;
                size_bytes: string;
                source: unknown;
                downloaded_at: Date;
                reason: string | null;
            }>({
                text: `SELECT d.index_root_id, d.path, d.version, d.size_bytes::text AS size_bytes, d.source, d.downloaded_at, d.reason
                       FROM unnest($1::text[], $2::text[]) AS k(index_root_id, path)
                       JOIN cortex_downloads d ON d.index_root_id = k.index_root_id AND d.path = k.path`,
                values: [page.map((file) => file.indexRootId), page.map((file) => file.path)],
            });
            return rows.map((row) => ({
                indexRootId: row.index_root_id,
                path: row.path,
                version: row.version,
                sizeBytes: Number(row.size_bytes),
                source: DownloadSourceSchema.parse(row.source),
                downloadedAt: row.downloaded_at.toISOString(),
                reason: row.reason,
            }));
        }),
    ).map((pages) => pages.flat());
}

/** The next page of the rows of an index root after the path `after`, in the byte order of the paths, for a sync. */
export function readDownloadPage(q: Querier, indexRootId: string, after: string | null): ResultAsync<{ path: string; version: string }[], DbError> {
    return tryQuery("downloads.readPage", async () => {
        const { rows } = await q.query<{ path: string; version: string }>({
            text: "SELECT path, version FROM cortex_downloads WHERE index_root_id = $1 AND path > $2 ORDER BY path LIMIT $3",
            values: [indexRootId, after ?? "", ITEM_PAGE_ROWS],
        });
        return rows;
    });
}

/**
 * Delete the rows of a set of paths of an index root that are older than `before`, and give the count. A sync calls it
 * for the files that are gone, with the time of the database from before its listing, as text with its microseconds.
 */
export function deleteDownloads(q: Querier, indexRootId: string, paths: readonly string[], before: string): ResultAsync<number, DbError> {
    return eachPage(paths, (page) =>
        tryMutation("downloads.delete", async () => {
            // The lock is a condition of the delete, not a statement before it, because a pool commits each statement
            // alone. The subquery has no column of the table, thus Postgres runs it before the delete reads its first row.
            const { rowCount } = await q.query({
                text: `DELETE FROM cortex_downloads
                       WHERE index_root_id = $1 AND path = ANY($2::text[]) AND downloaded_at < $3::timestamptz
                         AND (SELECT pg_advisory_xact_lock(${LEDGER_LOCK_SPACE}, hashtext($1))) IS NOT NULL`,
                values: [indexRootId, page, before],
            });
            return rowCount ?? 0;
        }),
    ).map(sumOf);
}
