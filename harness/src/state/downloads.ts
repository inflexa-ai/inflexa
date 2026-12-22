/**
 * The download ledger: the rows of `cortex_downloads`, one for each downloaded file, with its source and the key of
 * its request. A row hangs off the record of its staged file (`cortex_index_root_files`), thus it goes with that record.
 *
 * A row speaks for its file only while the record holds the hash of the row. Thus each read compares the two hashes,
 * and a file that changed has no source and completes no request.
 *
 * Each accessor that takes a set of files sends one statement for each page of at most
 * {@link INDEX_ROOT_FILE_PAGE_PATHS} files. The write is one transaction: a lock of its index roots, a delete for
 * each page of requests, and an insert for each page of files.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { DownloadSourceSchema, type DownloadSource } from "../downloads/source.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";
import { eachPage, LEDGER_LOCK_SPACE, type IndexRootFileKey } from "./index-root-files.js";

/** What the ledger records of one downloaded file. */
export type DownloadRow = {
    readonly indexRootId: string;
    readonly path: string;
    /** The SHA-256 of the bytes that came, as 64 lowercase hex digits. */
    readonly sha256: string;
    readonly requestKey: string;
    /** The path, in the index root, of the file or of the folder that the request gave. */
    readonly requestPath: string;
    /** The count of the files of the request, also of a file that has no row. */
    readonly requestFiles: number;
    readonly source: DownloadSource;
    readonly analysisId: string;
};

/** A request whose files are all staged with the bytes that came. */
export type CompleteDownload = {
    readonly indexRootId: string;
    readonly requestPath: string;
    readonly files: number;
    readonly bytes: number;
    /** The first paths, in the order of the key. */
    readonly paths: string[];
};

export type DownloadedFile = {
    readonly indexRootId: string;
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly source: DownloadSource;
    /** ISO 8601, from the database clock. */
    readonly downloadedAt: string;
};

/**
 * Write the rows of a set of downloaded files. The batch replaces each request that it names (an index root, a key, and
 * a path), thus it must hold each file of that request: a row of the request that the batch does not name goes. A file
 * that has a row gets the new values, and a file that the batch names twice keeps its last entry. A file whose record
 * went since its stage gets no row, and the other rows go in.
 *
 * The batch goes in as a whole or not at all: a failure or a stop leaves the rows that were there. The writes of one
 * index root go one at a time, thus two writes of one request leave the rows of the later one. The lock is not on the
 * request, because a write can take the file of a different request, and two such writes then deadlock.
 */
export function writeDownloads(pool: Connectable, rows: readonly DownloadRow[]): ResultAsync<void, DbError> {
    // The files are in one order over all the pages, thus the locks of the records follow that of an index scan.
    const latest = [...new Map(rows.map((row) => [`${row.indexRootId}/${row.path}`, row] as const))].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, row]) => row);
    const requests = [...new Map(latest.map((row) => [JSON.stringify([row.indexRootId, row.requestKey, row.requestPath]), row] as const)).values()];
    const indexRootIds = [...new Set(latest.map((row) => row.indexRootId))];

    return withTransaction(pool, "downloads.write", (client) => {
        const lock = tryMutation("downloads.lock", () =>
            client.query({
                // The keys are taken in one order, thus two batches cannot each hold the lock that the other wants.
                text: `SELECT pg_advisory_xact_lock($1, k.key)
                       FROM (SELECT DISTINCT hashtext(r.id) AS key FROM unnest($2::text[]) AS r(id) ORDER BY key) AS k`,
                values: [LEDGER_LOCK_SPACE, indexRootIds],
            }),
        );
        // Each delete runs before the first insert: a delete after a page would remove rows of the same batch.
        const replace = (): ResultAsync<never[], DbError> =>
            eachPage(requests, (page) =>
                tryMutation("downloads.replace", async () => {
                    await client.query({
                        text: `DELETE FROM cortex_downloads d
                               USING unnest($1::text[], $2::text[], $3::text[]) AS r(index_root_id, request_key, request_path)
                               WHERE md5(d.request_key) = md5(r.request_key) AND d.request_key = r.request_key
                                 AND d.index_root_id = r.index_root_id AND d.request_path = r.request_path`,
                        values: [page.map((row) => row.indexRootId), page.map((row) => row.requestKey), page.map((row) => row.requestPath)],
                    });
                    return [];
                }),
            );
        const insert = (page: DownloadRow[]): ResultAsync<never[], DbError> =>
            tryMutation("downloads.write", async () => {
                await client.query({
                    // FOR KEY SHARE holds each parent record until the insert ends. Without it, a delete that commits
                    // between the join and the check of the foreign key fails the whole statement.
                    text: `INSERT INTO cortex_downloads
                             (index_root_id, path, sha256, request_key, request_path, request_files, source, analysis_id)
                           SELECT r.index_root_id, r.path, r.sha256, r.request_key, r.request_path, r.request_files, r.source::jsonb, r.analysis_id
                           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::text[], $8::text[])
                                  AS r(index_root_id, path, sha256, request_key, request_path, request_files, source, analysis_id)
                           JOIN cortex_index_root_files f ON f.index_root_id = r.index_root_id AND f.path = r.path
                           ORDER BY f.index_root_id, f.path
                           FOR KEY SHARE OF f
                           ON CONFLICT (index_root_id, path) DO UPDATE SET
                             sha256 = EXCLUDED.sha256, request_key = EXCLUDED.request_key, request_path = EXCLUDED.request_path,
                             request_files = EXCLUDED.request_files, source = EXCLUDED.source, analysis_id = EXCLUDED.analysis_id,
                             downloaded_at = EXCLUDED.downloaded_at`,
                    values: [
                        page.map((row) => row.indexRootId),
                        page.map((row) => row.path),
                        page.map((row) => row.sha256),
                        page.map((row) => row.requestKey),
                        page.map((row) => row.requestPath),
                        page.map((row) => row.requestFiles),
                        page.map((row) => JSON.stringify(row.source)),
                        page.map((row) => row.analysisId),
                    ],
                });
                return [];
            });
        return lock
            .andThen(replace)
            .andThen(() => eachPage(latest, insert))
            .map(() => undefined);
    });
}

/**
 * The request in one of the index roots, when each of its files is staged with the hash of its row. A request whose
 * file went or changed gives `null`. The first index root of the list wins, then the newest download.
 *
 * The rows of one request have one index root, one request path, and one count. Thus a download of the same request
 * to another folder, or with another count of files, is a group of its own and hides no complete one.
 *
 * The cost is linear in the files of the request, and the result holds at most `maxPaths` paths.
 */
export function findDownload(
    querier: Querier,
    indexRootIds: readonly string[],
    requestKey: string,
    maxPaths: number,
): ResultAsync<CompleteDownload | null, DbError> {
    if (indexRootIds.length === 0) return okAsync(null);
    return tryQuery("downloads.find", async () => {
        const { rows } = await querier.query<{ index_root_id: string; request_path: string; files: number; bytes: string; paths: string[] }>({
            text: `SELECT d.index_root_id, d.request_path, d.request_files AS files, sum(f.size_bytes)::text AS bytes,
                          (array_agg(d.path ORDER BY d.path))[1:$3::int] AS paths
                   FROM cortex_downloads d
                   JOIN cortex_index_root_files f ON f.index_root_id = d.index_root_id AND f.path = d.path AND f.sha256 = d.sha256
                   WHERE md5(d.request_key) = md5($2) AND d.request_key = $2 AND d.index_root_id = ANY($1::text[])
                   GROUP BY d.index_root_id, d.request_path, d.request_files
                   HAVING count(*) = d.request_files
                   ORDER BY array_position($1::text[], d.index_root_id), max(d.downloaded_at) DESC, d.request_path
                   LIMIT 1`,
            values: [indexRootIds, requestKey, Math.max(Math.trunc(maxPaths), 0)],
        });
        const row = rows[0];
        if (row === undefined) return null;
        return { indexRootId: row.index_root_id, requestPath: row.request_path, files: row.files, bytes: Number(row.bytes), paths: row.paths };
    });
}

/**
 * The sources of a set of files. A file with no row, or whose record holds another hash than the row, is absent.
 */
export function readDownloadSources(querier: Querier, keys: readonly IndexRootFileKey[]): ResultAsync<DownloadedFile[], DbError> {
    const unique = [...new Map(keys.map((key) => [`${key.indexRootId}/${key.path}`, key] as const)).values()];
    return eachPage(unique, (page) =>
        tryQuery("downloads.readSources", async () => {
            const { rows } = await querier.query<{
                index_root_id: string;
                path: string;
                sha256: string;
                size_bytes: string;
                source: unknown;
                downloaded_at: Date;
            }>({
                text: `SELECT d.index_root_id, d.path, d.sha256, f.size_bytes::text AS size_bytes, d.source, d.downloaded_at
                       FROM unnest($1::text[], $2::text[]) AS k(index_root_id, path)
                       JOIN cortex_downloads d ON d.index_root_id = k.index_root_id AND d.path = k.path
                       JOIN cortex_index_root_files f ON f.index_root_id = d.index_root_id AND f.path = d.path AND f.sha256 = d.sha256`,
                values: [page.map((key) => key.indexRootId), page.map((key) => key.path)],
            });
            return rows.map((row) => ({
                indexRootId: row.index_root_id,
                path: row.path,
                sha256: row.sha256,
                sizeBytes: Number(row.size_bytes),
                source: DownloadSourceSchema.parse(row.source),
                downloadedAt: row.downloaded_at.toISOString(),
            }));
        }),
    );
}
