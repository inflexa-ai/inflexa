/**
 * The download ledger: the rows of `cortex_downloads`, one for each key of a downloaded file, with its source, the
 * version that the host gave after the placement, the place of the placement, and the key of its request. No listing
 * deletes a row, and a row stays when its file moves.
 *
 * A row speaks for its file only while the file has the version of the row. A read gives the version of the row, and
 * the caller compares it with the version now, from a listing, a stat, or an item.
 *
 * A write keeps the key of each row (`cortex_unlisted_keys`), because a file can go before a look sees it.
 *
 * Order of the row locks (`unlisted-keys.ts` gives the order of each writer). A write takes the advisory lock of each index
 * root of its rows, then the profile row of each one, then in one statement each row that it deletes or replaces, by
 * `file_key COLLATE "C"`, before its first change. Its inserts follow the same order, then the kept keys, and `also` runs last.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { DownloadSourceSchema, type DownloadSource } from "../downloads/source.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";
import { eachPage, isFileKey, isItemPath, ITEM_PAGE_ROWS } from "./file-rows.js";
import { KEEP_DOWNLOADED } from "./unlisted-keys.js";

/** The first key of the advisory lock of an index root, which each write of the ledger holds. */
const LEDGER_LOCK_SPACE = 5_220_931;

/** What the ledger records of one downloaded file. */
export type DownloadRow = {
    readonly fileKey: string;
    /** Where the host placed the file, at the time of the download. */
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

/** A request that has a row for each of its files, with the places that the files have now. */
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
 * Write the rows of a set of downloaded files, and make the profile row of an index root that has none. A key that has a
 * row gets the new values. The batch replaces each request that it names (an index root, a key, and a path), thus it
 * must hold each file of that request: a row of the request that the batch does not name goes. A key that the batch
 * names twice keeps its last entry. A file with no key, or whose path breaks the rule of the table, gets no row. The key
 * of each row is kept, thus a look asks about a file that went before it saw it.
 *
 * The batch goes in as a whole or not at all: a failure or a stop leaves the rows that were there. The writes of one
 * index root go one at a time, thus two writes of one request leave the rows of the later one. The lock is not on the
 * request, because a write can take the file of a different request, and two such writes then deadlock.
 *
 * `also` runs in the transaction after the rows, and its `err` rolls them back. With no row it runs alone, because the
 * files of a download can all have no key.
 */
export function writeDownloads(
    pool: Connectable,
    rows: readonly DownloadRow[],
    also?: (client: TransactionQuerier) => ResultAsync<void, DbError>,
): ResultAsync<void, DbError> {
    const accepted = rows.filter((row) => isItemPath(row.path) && isFileKey(row.fileKey));
    // The byte order of UTF-8 is the order of the collation `C`; the order of `<` on strings is not.
    const latest = [...new Map(accepted.map((row) => [row.fileKey, row] as const)).values()].sort((a, b) =>
        Buffer.compare(Buffer.from(a.fileKey), Buffer.from(b.fileKey)),
    );
    const requests = [...new Map(rows.map((row) => [JSON.stringify([row.indexRootId, row.requestKey, row.requestPath]), row] as const)).values()];
    const indexRootIds = [...new Set(rows.map((row) => row.indexRootId))];
    if (rows.length === 0) return also === undefined ? okAsync(undefined) : withTransaction(pool, "downloads.write", also);

    return withTransaction(pool, "downloads.write", (client) => {
        // One statement over the whole batch: a lock for each page would not follow the order of the keys.
        const hold = (): ResultAsync<void, DbError> =>
            tryMutation("downloads.hold", async () => {
                await client.query({
                    text: `SELECT FROM cortex_downloads
                           WHERE file_key = ANY(ARRAY(
                                   SELECT d.file_key FROM unnest($1::text[], $2::text[], $3::text[]) AS r(index_root_id, request_key, request_path)
                                   JOIN cortex_downloads d
                                     ON md5(d.request_key) = md5(r.request_key) AND d.request_key = r.request_key
                                    AND d.index_root_id = r.index_root_id AND d.request_path = r.request_path
                                   UNION ALL
                                   SELECT unnest($4::text[])))
                           ORDER BY file_key COLLATE "C" FOR UPDATE`,
                    values: [
                        requests.map((row) => row.indexRootId),
                        requests.map((row) => row.requestKey),
                        requests.map((row) => row.requestPath),
                        latest.map((row) => row.fileKey),
                    ],
                });
            });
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
                             (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id, reason)
                           SELECT r.file_key, r.index_root_id, r.path, r.version, r.size_bytes, r.request_key, r.request_path, r.request_files,
                                  r.source::jsonb, r.analysis_id, r.reason
                           FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::int[], $8::text[], $9::text[], $10::text[], $11::text[])
                                  AS r(index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id, reason, file_key)
                           ORDER BY r.file_key COLLATE "C"
                           ON CONFLICT (file_key) DO UPDATE SET
                             index_root_id = EXCLUDED.index_root_id, path = EXCLUDED.path, version = EXCLUDED.version,
                             size_bytes = EXCLUDED.size_bytes, request_key = EXCLUDED.request_key,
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
                        page.map((row) => row.fileKey),
                    ],
                });
            });
        // After the last insert, because the kept keys come after the download rows in the order of the locks.
        const keep = (): ResultAsync<unknown, DbError> =>
            eachPage(latest, (page) =>
                tryMutation("downloads.keep", async () => {
                    await client.query({ text: KEEP_DOWNLOADED, values: [page.map((row) => row.indexRootId), page.map((row) => row.fileKey)] });
                }),
            );
        return holdRoots(client, indexRootIds)
            .andThen(hold)
            .andThen(replace)
            .andThen(() => eachPage(latest, insert))
            .andThen(keep)
            .andThen((): ResultAsync<void, DbError> => also?.(client) ?? okAsync(undefined));
    });
}

/**
 * The place of the file of the row `d` now: a place where an index root of `$1` lists its key, the placement first. No
 * row: no index root of `$1` lists the key.
 *
 * The `OFFSET 0` keeps the index roots out of the choice of the index: with no statistics, the primary key would read each
 * row of the index roots for each file.
 */
const LISTED_NOW = `LEFT JOIN LATERAL (
        SELECT f.index_root_id, f.path
        FROM (SELECT index_root_id, path FROM cortex_listed_files WHERE file_key = d.file_key OFFSET 0) f
        WHERE f.index_root_id = ANY($1::text[])
        ORDER BY (f.index_root_id = d.index_root_id AND f.path = d.path) DESC, array_position($1::text[], f.index_root_id), f.path
        LIMIT 1) AS l ON true`;

/** The index root of a file now, or NULL when the place is in no index root of `$1`. */
const ROOT_NOW = "COALESCE(l.index_root_id, CASE WHEN d.index_root_id = ANY($1::text[]) THEN d.index_root_id END)";

/** The path of the file below the request path of its row, `''` for a request that is the one file. */
const BELOW = `CASE WHEN d.path = d.request_path THEN ''
                    ELSE substr(d.path, length(d.request_path) + CASE WHEN d.request_path = '' THEN 1 ELSE 2 END) END`;

/**
 * The newest complete request of each index root of `$1` for the key `$2`. A request is the rows of one placement root,
 * request path, and count. It is complete when its rows are that count, and one folder of one index root holds each file
 * at the path that it has below the request path. `request_path` is that folder now, or the path of the one file.
 */
const FIND_REQUESTS = `WITH placed AS (
        SELECT d.index_root_id AS row_root, d.request_path, d.request_files, d.downloaded_at, ${BELOW} AS below,
               ${ROOT_NOW} AS now_root, COALESCE(l.path, d.path) AS now_path
        FROM cortex_downloads d ${LISTED_NOW}
        WHERE md5(d.request_key) = md5($2) AND d.request_key = $2),
    based AS (
        SELECT p.*, CASE
                   WHEN p.below = '' THEN p.now_path
                   WHEN p.now_path = p.below THEN ''
                   WHEN right(p.now_path, length(p.below) + 1) = '/' || p.below THEN left(p.now_path, -(length(p.below) + 1))
               END AS base
        FROM placed p),
    complete AS (
        SELECT row_root, request_path, request_files, min(now_root) AS index_root_id, min(base) AS base, max(downloaded_at) AS newest
        FROM based
        GROUP BY row_root, request_path, request_files
        HAVING count(*) = request_files AND count(now_root) = request_files AND count(base) = request_files
           AND min(now_root) = max(now_root) AND min(base) = max(base))
    SELECT DISTINCT ON (array_position($1::text[], index_root_id)) index_root_id, base, row_root, request_path, request_files
    FROM complete
    ORDER BY array_position($1::text[], index_root_id), newest DESC, base, row_root`;

type ChosenRequest = { index_root_id: string; base: string; row_root: string; request_path: string; request_files: number };

async function filesOfRequests(q: Querier, indexRootIds: readonly string[], chosen: readonly ChosenRequest[], requestKey: string): Promise<CompleteDownload[]> {
    const nameOf = (root: string, path: string, files: number): string => JSON.stringify([root, path, files]);
    const downloads = new Map<string, CompleteDownload>(
        chosen.map((row) => [nameOf(row.row_root, row.request_path, row.request_files), { indexRootId: row.index_root_id, requestPath: row.base, files: [] }]),
    );
    // The check of the table refuses an empty key and an empty path, thus `''` starts at the first row.
    let after = { rowRoot: "", placed: "", fileKey: "" };
    for (;;) {
        const { rows } = await q.query<{
            row_root: string;
            placed: string;
            file_key: string;
            request_path: string;
            request_files: number;
            path: string;
            version: string;
            size_bytes: string;
        }>({
            // The subquery cuts the page before the probes of the listed files, thus only the files of the page are probed.
            text: `SELECT d.index_root_id AS row_root, d.path AS placed, d.file_key, d.request_path, d.request_files,
                          COALESCE(l.path, d.path) AS path, d.version, d.size_bytes::text AS size_bytes
                   FROM (SELECT * FROM cortex_downloads d
                         WHERE md5(d.request_key) = md5($5) AND d.request_key = $5 AND (d.index_root_id, d.path, d.file_key) > ($6, $7, $8)
                           AND (d.index_root_id, d.request_path, d.request_files) IN (SELECT * FROM unnest($2::text[], $3::text[], $4::int[]))
                         ORDER BY d.index_root_id, d.path, d.file_key LIMIT ${ITEM_PAGE_ROWS}) AS d ${LISTED_NOW}
                   ORDER BY d.index_root_id, d.path, d.file_key`,
            values: [
                indexRootIds,
                chosen.map((row) => row.row_root),
                chosen.map((row) => row.request_path),
                chosen.map((row) => row.request_files),
                requestKey,
                after.rowRoot,
                after.placed,
                after.fileKey,
            ],
        });
        for (const row of rows) {
            downloads
                .get(nameOf(row.row_root, row.request_path, row.request_files))
                ?.files.push({ path: row.path, version: row.version, sizeBytes: Number(row.size_bytes) });
        }
        const last = rows.at(-1);
        if (rows.length < ITEM_PAGE_ROWS || last === undefined) {
            // A delete after the choice leaves a part of a request, which is not complete.
            return chosen.flatMap((row) => {
                const download = downloads.get(nameOf(row.row_root, row.request_path, row.request_files));
                if (download?.files.length !== row.request_files) return [];
                return [{ ...download, files: download.files.sort((a, b) => (a.path < b.path ? -1 : 1)) }];
            });
        }
        after = { rowRoot: last.row_root, placed: last.placed, fileKey: last.file_key };
    }
}

/**
 * The newest complete request of each index root of the list, in the order of the list, with each file of it at its
 * place now: see `FIND_REQUESTS`.
 *
 * The caller asks the host for the versions of the files now, and takes no request with a changed one. The cost is
 * linear in the rows of the request key.
 */
export function findDownloads(q: Querier, indexRootIds: readonly string[], requestKey: string): ResultAsync<CompleteDownload[], DbError> {
    if (indexRootIds.length === 0) return okAsync([]);
    return tryQuery("downloads.find", async () => {
        const { rows } = await q.query<ChosenRequest>({ text: FIND_REQUESTS, values: [indexRootIds, requestKey] });
        return rows.length === 0 ? [] : filesOfRequests(q, indexRootIds, rows, requestKey);
    });
}

/**
 * The row of each asked file `$1`, `$2`, with `$3` the index roots of the whole call. A file is the row whose key its
 * index root lists at its path. Else it is the row placed there, unless the path lists another key, or an index root of
 * the call lists the key of the row at another place: another path, or the same path of another index root.
 */
const READ_SOURCES = `SELECT k.index_root_id, k.path, d.version, d.size_bytes::text AS size_bytes, d.source, d.downloaded_at, d.reason
    FROM unnest($1::text[], $2::text[]) AS k(index_root_id, path)
    CROSS JOIN LATERAL (
        (SELECT d.* FROM cortex_listed_files f JOIN cortex_downloads d ON d.file_key = f.file_key
         WHERE f.index_root_id = k.index_root_id AND f.path = k.path)
        UNION ALL
        (SELECT d.* FROM cortex_downloads d
         WHERE d.index_root_id = k.index_root_id AND d.path = k.path
           AND NOT EXISTS (SELECT FROM cortex_listed_files f
                           WHERE f.index_root_id = k.index_root_id AND f.path = k.path AND f.file_key <> d.file_key)
           AND NOT EXISTS (SELECT FROM cortex_listed_files f
                           WHERE f.file_key = d.file_key AND f.index_root_id = ANY($3::text[])
                             AND (f.index_root_id, f.path) <> (k.index_root_id, k.path))
         ORDER BY d.downloaded_at DESC)
        LIMIT 1
    ) AS d`;

/**
 * The row of each file of the list that has one, whatever its version, and one row for a file that the list names two
 * times. The caller compares `version` with the version of the file now. The host lists a whole folder to give one
 * version, thus a caller asks it only for a file with a row. After an abort of `signal` no further page starts.
 */
export function readDownloadSources(q: Querier, files: readonly ProjectFile[], signal?: AbortSignal): ResultAsync<DownloadedFile[], DbError> {
    const op = "downloads.readSources";
    const unique = [...new Map(files.map((file) => [JSON.stringify([file.indexRootId, file.path]), file] as const)).values()];
    const indexRootIds = [...new Set(unique.map((file) => file.indexRootId))];
    const ask = (page: readonly ProjectFile[]): ResultAsync<DownloadedFile[], DbError> =>
        tryQuery(op, async () => {
            const { rows } = await q.query<{
                index_root_id: string;
                path: string;
                version: string;
                size_bytes: string;
                source: unknown;
                downloaded_at: Date;
                reason: string | null;
            }>({ text: READ_SOURCES, values: [page.map((file) => file.indexRootId), page.map((file) => file.path), indexRootIds] });
            return rows.map((row) => ({
                indexRootId: row.index_root_id,
                path: row.path,
                version: row.version,
                sizeBytes: Number(row.size_bytes),
                source: DownloadSourceSchema.parse(row.source),
                downloadedAt: row.downloaded_at.toISOString(),
                reason: row.reason,
            }));
        });
    return eachPage(unique, ask, { op, signal }).map((pages) => pages.flat());
}
