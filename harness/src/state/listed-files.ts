/**
 * The listed files: the rows of `cortex_listed_files`, the files and the datasets of an index root as the last look saw
 * them. A row holds no fact of a run, and no other record refers to it by its path. It goes with the profile row of its
 * index root.
 *
 * A file that leaves an index root leaves a row in `cortex_left_files` when its row names a group, or when the index root
 * holds a result, because the stored words and headers can speak about it. No profile describes a file in the folder of an
 * analysis. Thus only a listed row outside of the folders keeps a key from leaving, and a row in a folder that goes leaves
 * no left file when a row of `cortex_outputs` has its key: that file is a saved output. A listing of a key at a path
 * outside of the folders deletes its left file, and a key that stays listed in a folder keeps it. `writeListedKeys`
 * deletes the left file of each key that it writes, because a profile gives keys only for files outside of the folders. A
 * record of stored files does so only when the folder of its analysis is `""`. A look writes the new row of a moved file
 * before it deletes the old one, also in another page, thus a file that only moved outside of the folders has no row at
 * the end of the look.
 *
 * Each write that takes a key away from the listed rows keeps that key in `cortex_unlisted_keys`, also when another row
 * has it. `unlisted-keys.ts` gives the order of the row locks: the profile row of the index root (a key share), its
 * listed rows by path, the left files that the write deletes by key, then those that it inserts or updates by key, then
 * the kept keys.
 */

import type { ResultAsync } from "neverthrow";

import { indexedPathsOf } from "../input-scan/companions.js";
import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import { presentAt } from "../lib/present.js";
import type { Querier } from "./db.js";
import type { ProjectFile } from "./downloads.js";
import {
    cleanColumns,
    eachPage,
    factsRecord,
    IS_FILE_SHAPE,
    isFileKey,
    isItemPath,
    ITEM_PAGE_ROWS,
    keyOrNull,
    outsideFoldersSql,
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
import { keptSql } from "./unlisted-keys.js";
import { anyGroupSql, keySetSql } from "./word-rights.js";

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
 * The delete of the left files of the index root `$1` with a key that the query `keys` gives, as the common table
 * expressions `held_left` and `relisted` of a write. It reads a count of `after`, thus it locks no left file before the
 * locks of `after`.
 */
function relistedSql(keys: string, after: string): string {
    return `held_left AS (
        SELECT file_key FROM cortex_left_files
        WHERE index_root_id = $1 AND file_key = ANY(ARRAY(${keys})) AND (SELECT count(*) FROM ${after}) >= 0
        ORDER BY file_key COLLATE "C" FOR UPDATE),
    relisted AS (
        DELETE FROM cortex_left_files
        WHERE index_root_id = $1 AND file_key = ANY(ARRAY(SELECT file_key FROM held_left)) AND (SELECT count(*) FROM held_left) >= 0
        RETURNING 1)`;
}

/**
 * The locks of a write that takes keys away from listed rows, as the common table expression `held`: the rows of the index
 * root `$1` at the paths of the query `paths`, and each of its rows with a key of the query `keys`, which gives each key
 * one time. The locks are taken in the order of the paths. After a wait for another write, a lock gives a row only when it
 * is still there, with its newest key. The `OFFSET 0` keeps the index root out of the choice of the index.
 */
function heldSql(paths: string, keys: string): string {
    return `held AS MATERIALIZED (
        SELECT path, file_key FROM cortex_listed_files
        WHERE index_root_id = $1 AND path = ANY(ARRAY(
                ${paths}
                UNION ALL
                SELECT o.path FROM (${keys}) AS k
                CROSS JOIN LATERAL (SELECT index_root_id, path FROM cortex_listed_files WHERE file_key = k.file_key OFFSET 0) AS o
                WHERE o.index_root_id = $1))
          AND ${ROOT_HELD}
        ORDER BY path FOR UPDATE)`;
}

/**
 * The left files of the listed rows of `gone` (`index_root_id`, `path`, `file_key`, `group_key`), which the statement
 * deletes or gives another key, as the common table expression `departed`. A key gets a row when its row names a group
 * or the index root `$1` holds a result, and no row of `held` ({@link heldSql}) outside `gone` and outside the folders
 * `folders` of the known analyses has the key. A row of `gone` in one of these folders gives no row when a row of
 * `cortex_outputs` has its key. A row with the key that `held` does not have gives no such answer,
 * thus the key gets a left file. Only a save of the facts or a profile sets a group, and a save of the
 * facts writes the groups and their headers before the result. Two names of one key in two groups shut each group. A left
 * file that is still there keeps its group, and it shuts each group when it or the new one does, or when their groups
 * differ. It waits for the next rewrite. The insert reads a count of `after`, thus it locks no left file before the locks
 * of `after`.
 */
function departedSql(gone: string, folders: string, after: string): string {
    return `gone_paths AS MATERIALIZED (
        ${keySetSql("g.path", `${gone} AS g`)}),
    staying AS MATERIALIZED (
        ${keySetSql("h.file_key", `held AS h WHERE NOT (SELECT keys FROM gone_paths) ? h.path AND ${outsideFoldersSql("h.path", folders)}`)}),
    departed AS (
        INSERT INTO cortex_left_files AS f (index_root_id, file_key, group_key, any_group)
        SELECT $1, g.file_key, min(g.group_key), bool_or(${anyGroupSql("g")}) OR count(DISTINCT g.group_key) > 1
        FROM ${gone} AS g
        WHERE g.file_key IS NOT NULL AND (SELECT count(*) FROM ${after}) >= 0
          AND (g.group_key IS NOT NULL OR (SELECT p.result IS NOT NULL FROM cortex_index_root_profiles p WHERE p.index_root_id = $1))
          AND (${outsideFoldersSql("g.path", folders)}
               OR (SELECT true FROM cortex_outputs o WHERE o.file_key = g.file_key LIMIT 1) IS NOT TRUE)
          AND NOT (SELECT keys FROM staying) ? g.file_key
        GROUP BY g.file_key
        ORDER BY g.file_key COLLATE "C"
        ON CONFLICT (index_root_id, file_key) DO UPDATE SET
            any_group = f.any_group OR EXCLUDED.any_group OR f.group_key IS DISTINCT FROM EXCLUDED.group_key, rewrite_id = NULL
        RETURNING 1)`;
}

/**
 * The next page of the listed files of an index root after the path `after`, in the byte order of the paths.
 *
 * The index root is a condition outside the subquery, and the subquery compares the pair. An equality beside the pair
 * gives a bitmap scan and a sort of each row after `after` while the statistics do not count the index root. The price
 * is at most one page of rows of the next index root.
 */
export function readListedPage(q: Querier, indexRootId: string, after: string | null): ResultAsync<StoredListedFile[], DbError> {
    return tryQuery("listedFiles.readPage", async () => {
        const { rows } = await q.query<ShapeColumns & { path: string; version: string; size: string; file_key: string | null }>({
            text: `SELECT path, version, size_bytes AS size, shape, members, any_slice_name, file_key
                   FROM (SELECT * FROM cortex_listed_files WHERE (index_root_id, path) > ($1, $2) ORDER BY index_root_id, path LIMIT $3) AS l
                   WHERE index_root_id = $1 ORDER BY path`,
            // The check of the table refuses an empty path, and `''` sorts before each other text.
            values: [indexRootId, after ?? "", ITEM_PAGE_ROWS],
        });
        return rows.map((row) => ({ path: row.path, version: row.version, sizeBytes: Number(row.size), fileKey: row.file_key, ...shapeOf(row) }));
    });
}

/**
 * The files of the list that their index root lists, in the order of the list. A folder dataset is none. A data file and
 * its index files are one row, `indexed`, at the path of the data file, thus that row also shows an index file. It does
 * not tell which index files it holds, thus it shows each one that the data file can have. After an abort of `signal` no
 * further page starts.
 */
export function queryListedFilePaths(q: Querier, files: readonly ProjectFile[], signal?: AbortSignal): ResultAsync<ProjectFile[], DbError> {
    const op = "listedFiles.queryPaths";
    const places = files.flatMap((file) => [file.path, ...indexedPathsOf(file.path)].filter(isItemPath).map((path) => ({ file, path })));
    const ask = (page: typeof places): ResultAsync<ProjectFile[], DbError> =>
        tryQuery(op, async () => {
            const { rows } = await q.query<{ n: number; shape: ShapeColumns["shape"] }>({
                // The `LIMIT` keeps one read of the key for each place: with no statistics, a join reads the whole table.
                text: `SELECT k.n::int AS n, f.shape
                       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS k(index_root_id, path, n)
                       CROSS JOIN LATERAL (SELECT shape FROM cortex_listed_files f
                                           WHERE f.index_root_id = k.index_root_id AND f.path = k.path LIMIT 1) AS f`,
                values: [page.map(({ file }) => file.indexRootId), page.map(({ path }) => path)],
            });
            return rows.flatMap(({ n, shape }) => {
                const { file, path } = presentAt(page, n - 1, "the place of the listed row");
                const isShown = path === file.path ? IS_FILE_SHAPE[shape] : shape === "indexed";
                return isShown ? [file] : [];
            });
        });
    return eachPage(places, ask, { op, signal }).map((pages) => {
        const shown = new Set(pages.flat());
        return files.filter((file) => shown.has(file));
    });
}

/**
 * A row changes for another version, another key, and another time, which replaces the row of a stored output.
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
 *
 * `held` locks the rows at the paths of the input and the rows that share a key which one of them can lose. `written`
 * gives the key and the group that each row had before it:
 * also those of a row that another write committed after the snapshot, which no read of this statement can see.
 * `listed_outside` holds the keys of the input at paths outside of the folders `$3`: they delete their left files.
 * `keyed_again` holds the rows whose key goes and is none of these.
 */
const UPSERT_LISTED_FILES = `WITH input AS (
        SELECT * FROM json_to_recordset($2::json)
            AS r(${PAGE_FIELDS}, shape text, members int, any_slice_name boolean, version text, modified_at timestamptz, file_key text)),
    listed_outside AS (
        SELECT i.file_key FROM input AS i WHERE i.file_key IS NOT NULL AND ${outsideFoldersSql("i.path", "$3")}),
    ${heldSql(
        "SELECT path FROM input",
        `SELECT DISTINCT l.file_key FROM input AS r
         CROSS JOIN LATERAL (SELECT file_key, version FROM cortex_listed_files WHERE index_root_id = $1 AND path = r.path OFFSET 0) AS l
         WHERE l.file_key <> r.file_key OR (r.file_key IS NULL AND l.version <> r.version)`,
    )},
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
    WHERE (SELECT count(*) FROM held) >= 0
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
    RETURNING new.index_root_id, new.path, new.file_key, old.file_key AS old_key, old.group_key AS old_group),
    ${relistedSql("SELECT file_key FROM listed_outside", "written")},
    keyed_again AS (
        SELECT index_root_id, path, old_key AS file_key, old_group AS group_key FROM written
        WHERE old_key IS DISTINCT FROM file_key AND old_key <> ALL(ARRAY(SELECT file_key FROM listed_outside))),
    ${departedSql("keyed_again", "$3", "relisted")},
    ${keptSql("$1", "keyed_again", "departed")}
    SELECT count(*)::int AS written FROM written`;

/**
 * Write the files that a listing of an index root gave. Only a new file, and a file with another version, key, or time
 * change. A file of a new version gets the facts of that version, thus the columns of the old version go, and it keeps
 * the name of its group, unless its key changes too. A new row, a row of a new version, or a row of another key gets the
 * columns that its key has at that version. A file with an empty version is refused. A write of an index root with no
 * profile row fails.
 *
 * A row that gets another key or loses it keeps the old key, and leaves a left file for it, unless a file outside of
 * `outputFolders`, the folders of the known analyses, still has that key, or the row is in one of them and the key is that
 * of a saved output. A file outside of these folders deletes the left file of its key.
 */
export function upsertListedFiles(
    q: Querier,
    indexRootId: string,
    files: readonly ListedFile[],
    outputFolders: readonly string[] = [],
): ResultAsync<Written, DbError> {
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
            const { rows: counts } = await q.query<{ written: number }>({
                text: UPSERT_LISTED_FILES,
                values: [indexRootId, JSON.stringify(rows), outputFolders],
            });
            return counts[0]?.written ?? 0;
        }),
    ).map((counts) => ({ written: sumOf(counts), refused: refused + files.length - versioned.length }));
}

const DELETE_LISTED_FILES = `WITH ${heldSql(
    "SELECT unnest($2::text[])",
    "SELECT DISTINCT file_key FROM cortex_listed_files WHERE index_root_id = $1 AND path = ANY($2::text[])",
)},
    gone AS (
        DELETE FROM cortex_listed_files WHERE index_root_id = $1 AND path = ANY(ARRAY(SELECT path FROM held WHERE path = ANY($2::text[])))
        RETURNING index_root_id, path, file_key, group_key),
    ${departedSql("gone", "$3", "gone")},
    ${keptSql("$1", "gone", "departed")}
    SELECT count(*)::int AS deleted FROM gone`;

/**
 * Delete the listed files of an index root at a list of paths, and give the count. The key of a deleted file is kept. A
 * deleted file with a key leaves a left file, unless a listed file outside of `outputFolders`, the folders of the known
 * analyses, still has the key, or the deleted file is in one of them and the key is that of a saved output.
 */
export function deleteListedFiles(q: Querier, indexRootId: string, paths: readonly string[], outputFolders: readonly string[]): ResultAsync<number, DbError> {
    return eachPage(paths, (page) =>
        tryMutation("listedFiles.delete", async () => {
            const { rows } = await q.query<{ deleted: number }>({ text: DELETE_LISTED_FILES, values: [indexRootId, page, outputFolders] });
            return rows[0]?.deleted ?? 0;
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
    ${relistedSql("SELECT file_key FROM written", "written")}
    SELECT count(*)::int AS written FROM written`;

/** One statement can change a row only once, thus the last entry of a path wins. */
function lastOfEachPath<T extends { readonly path: string }>(rows: readonly T[]): T[] {
    return [...new Map(rows.map((row) => [row.path, row] as const)).values()];
}

/**
 * Write the key that the host gave a listed file, only on a row that has none and still has the version of the listing
 * that the caller read. The time of the last change stays. The left files of the written keys go.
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

/** The columns that a read of the header of one version of a file gave. */
export type ListedColumns = { readonly path: string; readonly version: string; readonly columns: readonly string[] };

/** Write the columns that a read of a header gave, only to the file that still has the version of the read. */
export function writeListedColumns(q: Querier, indexRootId: string, columns: readonly ListedColumns[]): ResultAsync<void, DbError> {
    return eachPage(lastOfEachPath(columns), (page) =>
        tryMutation("listedFiles.writeColumns", async () => {
            const rows = page.map((row) => ({ path: row.path, version: row.version, columns: cleanColumns(row.columns) }));
            await q.query({ text: WRITE_LISTED_COLUMNS, values: [indexRootId, JSON.stringify(rows)] });
        }),
    ).map(() => undefined);
}
