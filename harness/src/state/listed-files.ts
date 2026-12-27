/**
 * The listed files: the rows of `cortex_listed_files`, the files and the datasets of an index root as the last look saw
 * them. A row holds no fact of a run, and no other record refers to it by its path. It goes with the profile row of its
 * index root.
 *
 * Order of the row locks of a write: the profile row of the index root (a key share), its listed rows by path, then the
 * marks of the cleanup, by key and organization.
 */

import type { ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";
import {
    cleanColumns,
    eachPage,
    factsRecord,
    isFileKey,
    ITEM_PAGE_ROWS,
    keyOrNull,
    PAGE_FIELDS,
    shapeOf,
    shapeRecord,
    sumOf,
    writablePaths,
    type ItemFacts,
    type ItemShape,
    type ShapeColumns,
    type Written,
} from "./file-rows.js";

/**
 * A file as a listing gave it: the host gives its version, and its key when it knows one. A `null` key says nothing, and
 * it removes no stored key of the same version.
 */
export type ListedFile = ItemFacts & ItemShape & { readonly version: string; readonly modifiedAt: string; readonly fileKey: string | null };

export type StoredListedFile = Pick<ItemFacts, "path" | "sizeBytes"> & ItemShape & { readonly version: string; readonly fileKey: string | null };

/**
 * A share of the lock of the profile row of the index root `$1`, taken before the first row. A removal of the root
 * locks that row first, thus it cannot deadlock with a write of many rows. It gives no row when the profile is gone.
 */
export const ROOT_SHARE = "SELECT FROM cortex_index_root_profiles WHERE index_root_id = $1 FOR KEY SHARE";

/** {@link ROOT_SHARE} as a condition of a write, which holds also when the profile is gone. */
export const ROOT_HELD = `(SELECT count(*) FROM (${ROOT_SHARE}) AS root) >= 0`;

/**
 * The delete of the marks of the cleanup of the keys that the query `keys` gives, as the common table expressions
 * `marked` and `unmarked` of a write. It locks the marks by key and organization before it deletes them, the order of
 * each writer of marks. PostgreSQL promises no order of the data-changing parts of a statement, thus `marked` reads a
 * count of `after`, the part whose row locks come first.
 */
export function unmarkSql(keys: string, after: string): string {
    return `marked AS (
        SELECT file_key FROM cortex_gone_files
        WHERE file_key = ANY(ARRAY(${keys})) AND (SELECT count(*) FROM ${after}) >= 0
        ORDER BY file_key COLLATE "C", organization_id FOR UPDATE),
    unmarked AS (DELETE FROM cortex_gone_files WHERE file_key = ANY(ARRAY(SELECT file_key FROM marked)) RETURNING 1)`;
}

/** The next page of the listed files of an index root after the path `after`, in the byte order of the paths. */
export function readListedPage(q: Querier, indexRootId: string, after: string | null): ResultAsync<StoredListedFile[], DbError> {
    return tryQuery("listedFiles.readPage", async () => {
        const { rows } = await q.query<ShapeColumns & { path: string; version: string; size: string; file_key: string | null }>({
            text: `SELECT path, version, size_bytes AS size, shape, members, any_slice_name, file_key FROM cortex_listed_files
                   WHERE index_root_id = $1 AND path > $2 ORDER BY path LIMIT $3`,
            // The check of the table refuses an empty path, and `''` sorts before each other text.
            values: [indexRootId, after ?? "", ITEM_PAGE_ROWS],
        });
        return rows.map((row) => ({ path: row.path, version: row.version, sizeBytes: Number(row.size), fileKey: row.file_key, ...shapeOf(row) }));
    });
}

/**
 * The delete of the marks of the cleanup runs in the statement of the write, because a listed key is not gone. A row
 * changes for another version, another key, and another time, which replaces the row of a stored output.
 *
 * A look writes the row of a moved file before it deletes the old one, thus a written row with no columns takes those of
 * a listed row with its key and version, else those of the output whose stored copy it is. A row with no key asks for
 * none. Each row reads them in place: with no statistics, a join of these reads with the input can become a nested loop,
 * which reads the columns of the whole page one time for each row.
 *
 * In the same way a new row takes the group of a listed row of its key in its own index root, thus a member that moved
 * stays one until the next profile. A row whose key changes to another key is another file: it takes what a new row of
 * that key takes. Each other row keeps its group. The `OFFSET 0` keeps the index root out
 * of the choice of the index: with no statistics, the primary key would read each row of the index root for each file.
 */
const UPSERT_LISTED_FILES = `WITH input AS (
        SELECT * FROM json_to_recordset($2::json)
            AS r(${PAGE_FIELDS}, shape text, members int, any_slice_name boolean, version text, modified_at timestamptz, file_key text)),
    written AS (
    INSERT INTO cortex_listed_files AS l (index_root_id, path, shape, members, any_slice_name, size_bytes, format, columns, version, modified_at, file_key, group_key)
    SELECT $1, r.path, r.shape, r.members, r.any_slice_name, r.size_bytes, r.format,
           COALESCE(r.columns, CASE WHEN r.file_key IS NOT NULL THEN COALESCE(
               (SELECT f.columns FROM cortex_listed_files f
                WHERE f.file_key = r.file_key AND f.version = r.version AND f.columns IS NOT NULL LIMIT 1),
               (SELECT o.columns FROM cortex_outputs o
                WHERE o.file_key = r.file_key AND o.stored_version = r.version AND o.columns IS NOT NULL LIMIT 1)) END),
           r.version, r.modified_at, r.file_key,
           CASE WHEN r.file_key IS NOT NULL THEN
               (SELECT g.group_key FROM (SELECT index_root_id, group_key FROM cortex_listed_files WHERE file_key = r.file_key OFFSET 0) AS g
                WHERE g.index_root_id = $1 AND g.group_key IS NOT NULL LIMIT 1) END
    FROM input r
    WHERE ${ROOT_HELD}
    ORDER BY r.path COLLATE "C"
    ON CONFLICT (index_root_id, path) DO UPDATE SET
        shape = EXCLUDED.shape, members = EXCLUDED.members, any_slice_name = EXCLUDED.any_slice_name, size_bytes = EXCLUDED.size_bytes,
        format = EXCLUDED.format, version = EXCLUDED.version, modified_at = EXCLUDED.modified_at,
        file_key = COALESCE(EXCLUDED.file_key, CASE WHEN l.version = EXCLUDED.version THEN l.file_key END),
        columns = CASE WHEN l.version IS DISTINCT FROM EXCLUDED.version OR l.file_key <> EXCLUDED.file_key THEN EXCLUDED.columns ELSE l.columns END,
        changed_at = CASE WHEN l.version IS DISTINCT FROM EXCLUDED.version OR l.file_key <> EXCLUDED.file_key THEN clock_timestamp() ELSE l.changed_at END,
        group_key = CASE WHEN l.file_key <> EXCLUDED.file_key THEN EXCLUDED.group_key ELSE l.group_key END
    WHERE l.version IS DISTINCT FROM EXCLUDED.version
       OR l.modified_at IS DISTINCT FROM EXCLUDED.modified_at
       OR (EXCLUDED.file_key IS NOT NULL AND l.file_key IS DISTINCT FROM EXCLUDED.file_key)
    RETURNING 1),
    ${unmarkSql("SELECT file_key FROM input", "written")}
    SELECT count(*)::int AS written FROM written`;

/**
 * Write the files that a listing of an index root gave. Only a new file, and a file with another version, key, or time
 * change. A file of a new version gets the facts of that version, thus the columns of the old version go, and it keeps
 * the name of its group, unless its key changes too. A new row, a row of a new version, or a row of another key gets the
 * columns that its key has at that version. A file with an empty version is refused. A write of an index root with no
 * profile row fails.
 */
export function upsertListedFiles(q: Querier, indexRootId: string, files: readonly ListedFile[]): ResultAsync<Written, DbError> {
    const versioned = files.filter((file) => file.version !== "");
    const { kept, refused } = writablePaths(versioned);
    return eachPage(kept, (page) =>
        tryMutation("listedFiles.upsert", async () => {
            const rows = page.map((file) => ({
                ...factsRecord(file),
                ...shapeRecord(file),
                version: file.version,
                modified_at: file.modifiedAt,
                file_key: keyOrNull(file.fileKey),
            }));
            const { rows: counts } = await q.query<{ written: number }>({ text: UPSERT_LISTED_FILES, values: [indexRootId, JSON.stringify(rows)] });
            return counts[0]?.written ?? 0;
        }),
    ).map((counts) => ({ written: sumOf(counts), refused: refused + files.length - versioned.length }));
}

/** Delete the listed files of an index root at a list of paths, and give the count. */
export function deleteListedFiles(q: Querier, indexRootId: string, paths: readonly string[]): ResultAsync<number, DbError> {
    return eachPage(paths, (page) =>
        tryMutation("listedFiles.delete", async () => {
            const { rowCount } = await q.query({
                text: "DELETE FROM cortex_listed_files WHERE index_root_id = $1 AND path = ANY($2::text[])",
                values: [indexRootId, page],
            });
            return rowCount ?? 0;
        }),
    ).map(sumOf);
}

const WRITE_LISTED_KEYS = `WITH input AS (SELECT * FROM json_to_recordset($2::json) AS r(path text, version text, file_key text)),
    held AS (
        SELECT l.path, r.file_key FROM cortex_listed_files l JOIN input r ON r.path = l.path AND r.version = l.version
        WHERE l.index_root_id = $1 AND l.file_key IS NULL AND ${ROOT_HELD}
        ORDER BY l.path FOR NO KEY UPDATE OF l),
    written AS (
        UPDATE cortex_listed_files AS l SET file_key = h.file_key FROM held h
        WHERE l.index_root_id = $1 AND l.path = h.path RETURNING l.file_key),
    ${unmarkSql("SELECT file_key FROM written", "written")}
    SELECT count(*)::int AS written FROM written`;

/** One statement can change a row only once, thus the last entry of a path wins. */
function lastOfEachPath<T extends { readonly path: string }>(rows: readonly T[]): T[] {
    return [...new Map(rows.map((row) => [row.path, row] as const)).values()];
}

/**
 * Write the key that the host gave a listed file, only on a row that has none and still has the version of the listing
 * that the caller read. The time of the last change stays. The marks of the cleanup of the written keys go, because a
 * listed key is not gone.
 */
export function writeListedKeys(
    q: Querier,
    indexRootId: string,
    keys: readonly { readonly path: string; readonly version: string; readonly fileKey: string }[],
): ResultAsync<void, DbError> {
    return eachPage(lastOfEachPath(keys.filter(({ fileKey }) => isFileKey(fileKey))), (page) =>
        tryMutation("listedFiles.writeKeys", async () => {
            const rows = page.map(({ path, version, fileKey }) => ({ path, version, file_key: fileKey }));
            await q.query({ text: WRITE_LISTED_KEYS, values: [indexRootId, JSON.stringify(rows)] });
        }),
    ).map(() => undefined);
}

const WRITE_LISTED_COLUMNS = `WITH input AS (SELECT * FROM json_to_recordset($2::json) AS r(path text, version text, columns text[])),
    held AS (
        SELECT l.path, r.columns FROM cortex_listed_files l JOIN input r ON r.path = l.path AND r.version = l.version
        WHERE l.index_root_id = $1 AND l.columns IS DISTINCT FROM r.columns AND ${ROOT_HELD}
        ORDER BY l.path FOR NO KEY UPDATE OF l)
    UPDATE cortex_listed_files AS l SET columns = h.columns FROM held h WHERE l.index_root_id = $1 AND l.path = h.path`;

/** Write the columns that a read of a header gave, only to the file that still has the version of the read. */
export function writeListedColumns(
    q: Querier,
    indexRootId: string,
    columns: readonly { readonly path: string; readonly version: string; readonly columns: readonly string[] }[],
): ResultAsync<void, DbError> {
    return eachPage(lastOfEachPath(columns), (page) =>
        tryMutation("listedFiles.writeColumns", async () => {
            const rows = page.map((row) => ({ path: row.path, version: row.version, columns: cleanColumns(row.columns) }));
            await q.query({ text: WRITE_LISTED_COLUMNS, values: [indexRootId, JSON.stringify(rows)] });
        }),
    ).map(() => undefined);
}
