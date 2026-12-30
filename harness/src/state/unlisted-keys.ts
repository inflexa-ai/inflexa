/**
 * The keys of the files that left an index root: the rows of `cortex_unlisted_keys`, one for each index root and key.
 * Each statement that takes a key away from the listed files keeps it here ({@link keptSql}), and each write of download
 * rows keeps their keys, also a key that a listed row has. A look drops the kept keys that need no question, asks the host
 * about the others of its index root, and erases what the harness knows about the gone ones. A kept key hides no words,
 * and a region stays.
 *
 * A listing that is not committed is no listing: {@link eraseGoneKeys} decides by the listed rows that its statement sees.
 *
 * The order of the row locks, which each statement on these tables follows:
 *
 * 1. the outputs, by path
 * 2. the profile rows, by id
 * 3. the listed files, by path
 * 4. the words: those on keys by `file_key COLLATE "C"`, then those on outputs by path
 * 5. the download rows, by `file_key COLLATE "C"`
 * 6. the left files, by `file_key COLLATE "C"`, then by index root
 * 7. the kept keys, by `file_key COLLATE "C"`, then by index root
 *
 * - A look takes 2, 3, 6, and 7. It deletes the left files of the keys that it lists outside of the output folders before it
 *   writes those of the keys that left. A key that leaves is listed until the look commits, thus {@link eraseGoneKeys} takes nothing of it.
 * - `recordStoredFiles` takes 1, 2, 3, 4, 6, and 7.
 * - `writeDownloads` takes its advisory locks, then 2, 5, and 7.
 * - A removal of a drive takes 2, 4, 5, and 6, then 3 and 7 by cascade. Its lock of the profile row stops each other
 *   writer of the listed files of the drive.
 * - A purge takes 1, then 4.
 * - {@link eraseGoneKeys} takes 2, 4, 5, 6, and 7.
 *
 * PostgreSQL promises no order of the data-changing parts of a statement, thus each part has a gate on the part before it:
 * `(SELECT count(*) FROM part) >= 0`. It is a filter that runs before the first row of a scan. An `= ANY(ARRAY(...))` is
 * no gate, because a scan that meets no row does not evaluate it.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import type { Querier } from "./db.js";
import { eachPage, isFileKey, ITEM_PAGE_ROWS, sumOf } from "./file-rows.js";

/**
 * The insert of the keys of `rows` (an index root and a key). It keeps each key, also one that an index root lists, because
 * {@link DROP_DONE_PAGE} drops the listed ones at the start of each question.
 *
 * A key that is kept already is written again, which makes a new version of its row. Thus a drop or an erase that runs at
 * the same time does not delete it: see {@link deleteSeenSql}.
 */
function keepSql(rows: string): string {
    return `INSERT INTO cortex_unlisted_keys (index_root_id, file_key)
        SELECT r.index_root_id, r.file_key FROM ${rows} AS r(index_root_id, file_key)
        WHERE r.file_key IS NOT NULL
        GROUP BY r.index_root_id, r.file_key
        ORDER BY r.file_key COLLATE "C", r.index_root_id
        ON CONFLICT (index_root_id, file_key) DO UPDATE SET file_key = EXCLUDED.file_key`;
}

/**
 * The keys of the listed rows `gone` (`file_key`), which the statement deletes or gives another key, kept for the
 * index root `indexRootId`, as the common table expression `kept` of a write. It reads a count of `after`, thus it locks no
 * kept key before the locks of `after`.
 */
export function keptSql(indexRootId: string, gone: string, after: string): string {
    const rows = `(SELECT ${indexRootId}::text, file_key FROM ${gone} WHERE (SELECT count(*) FROM ${after}) >= 0)`;
    return `kept AS (${keepSql(rows)})`;
}

/** Keep the key `$2` of each download row for its index root `$1`. */
export const KEEP_DOWNLOADED = keepSql("unnest($1::text[], $2::text[])");

/**
 * The next page of the kept keys of the index root `$1` after the key `$2`. The index root is a condition outside the
 * subquery, for the reason that `readListedPage` gives.
 */
const KEPT_PAGE = `SELECT file_key, row_version
    FROM (SELECT index_root_id, file_key, xmin AS row_version FROM cortex_unlisted_keys WHERE (index_root_id, file_key) > ($1, $2)
          ORDER BY index_root_id, file_key LIMIT ${ITEM_PAGE_ROWS}) AS k
    WHERE index_root_id = $1`;

/**
 * Whether `table` has a row of the key, as a scalar subquery with `LIMIT`: one probe of the key for each outer row, also
 * with no statistics, where an `EXISTS` can hash or scan the whole table.
 */
function probe(table: string, key: string): string {
    return `(SELECT true FROM ${table} p WHERE p.file_key = ${key} LIMIT 1)`;
}

/**
 * The delete of the kept keys of the index root `$1` that the common table expression `seen` (`file_key`, `row_version`)
 * decided on, as the expressions `held_kept` and `gone_kept`. `gate` is one more condition of the lock, and `lock` is its
 * clause. A write that keeps a key again after the snapshot of the statement makes a version with the transaction id of no
 * row of `seen`, thus that key stays. The `xmin` condition sees that also after the writer committed, because the lock
 * evaluates it again on the newest version.
 */
function deleteSeenSql(seen: string, gate: string, lock: string): string {
    return `held_kept AS (
        SELECT file_key FROM cortex_unlisted_keys WHERE index_root_id = $1 AND file_key = ANY(ARRAY(SELECT file_key FROM ${seen}))
          AND xmin = ANY(ARRAY(SELECT row_version FROM ${seen})) AND ${gate}
        ORDER BY file_key COLLATE "C" ${lock}),
    gone_kept AS (DELETE FROM cortex_unlisted_keys WHERE index_root_id = $1 AND file_key = ANY(ARRAY(SELECT file_key FROM held_kept)))`;
}

/**
 * The delete of the kept keys of one page that need no question: an index root lists the key, or the key has no words, no
 * download row, and no left file. It passes by a row that a write holds, because that write keeps the key.
 */
const DROP_DONE_PAGE = `WITH page AS MATERIALIZED (${KEPT_PAGE}),
    done AS (
        SELECT k.file_key, k.row_version FROM page k
        WHERE ${probe("cortex_listed_files", "k.file_key")} IS TRUE
           OR (${probe("cortex_file_notes", "k.file_key")} IS NOT TRUE
               AND ${probe("cortex_downloads", "k.file_key")} IS NOT TRUE
               AND ${probe("cortex_left_files", "k.file_key")} IS NOT TRUE)),
    ${deleteSeenSql("done", "true", "FOR UPDATE SKIP LOCKED")}
    SELECT count(*)::int AS keys, max(file_key) AS last FROM page`;

/** {@link DROP_DONE_PAGE} over all kept keys of an index root. */
function dropDoneKeys(q: Querier, indexRootId: string): ResultAsync<void, DbError> {
    return tryMutation("unlistedKeys.dropDone", async () => {
        // The check of the table refuses an empty key, and `''` sorts before each other text.
        let after = "";
        for (;;) {
            const { rows } = await q.query<{ keys: number; last: string | null }>({ text: DROP_DONE_PAGE, values: [indexRootId, after] });
            const { keys, last } = presentFirst(rows, "the row of an aggregate");
            if (keys < ITEM_PAGE_ROWS || last === null) return;
            after = last;
        }
    });
}

/**
 * The next page of the kept keys of an index root after the key `after`, in the order of the key: the keys to ask the host
 * about. The first page, `after` `null`, starts a look: it first drops each kept key that needs no question.
 */
export function readKeysToAsk(q: Querier, indexRootId: string, after: string | null): ResultAsync<string[], DbError> {
    const dropped = after === null ? dropDoneKeys(q, indexRootId) : okAsync(undefined);
    return dropped.andThen(() =>
        tryQuery("unlistedKeys.read", async () => {
            const { rows } = await q.query<{ file_key: string }>({ text: `${KEPT_PAGE} ORDER BY file_key`, values: [indexRootId, after ?? ""] });
            return rows.map((row) => row.file_key);
        }),
    );
}

/**
 * The delete of what the harness knows about the keys `$2` that are kept for the index root `$1` and that no index root
 * lists. A row of `cortex_outputs` stays, and it does not stop the delete.
 */
const ERASE_GONE = `WITH root AS (SELECT FROM cortex_index_root_profiles WHERE index_root_id = $1 FOR KEY SHARE),
    due AS MATERIALIZED (
        SELECT k.file_key, k.row_version FROM unnest($2::text[]) AS g(file_key)
        CROSS JOIN LATERAL (SELECT file_key, xmin AS row_version FROM cortex_unlisted_keys WHERE index_root_id = $1 AND file_key = g.file_key OFFSET 0) AS k
        WHERE (SELECT count(*) FROM root) >= 0 AND ${probe("cortex_listed_files", "k.file_key")} IS NOT TRUE),
    held_words AS (
        SELECT n.file_key FROM cortex_file_notes n WHERE n.file_key = ANY(ARRAY(SELECT file_key FROM due))
        ORDER BY n.file_key COLLATE "C" FOR UPDATE),
    words AS (
        DELETE FROM cortex_file_notes WHERE file_key = ANY(ARRAY(SELECT file_key FROM held_words)) AND (SELECT count(*) FROM held_words) >= 0
        RETURNING 1),
    held_downloads AS (
        SELECT d.file_key FROM cortex_downloads d WHERE d.file_key = ANY(ARRAY(SELECT file_key FROM due)) AND (SELECT count(*) FROM words) >= 0
        ORDER BY d.file_key COLLATE "C" FOR UPDATE),
    downloads AS (
        DELETE FROM cortex_downloads WHERE file_key = ANY(ARRAY(SELECT file_key FROM held_downloads)) AND (SELECT count(*) FROM held_downloads) >= 0
        RETURNING 1),
    held_left AS (
        SELECT file_key FROM cortex_left_files WHERE file_key = ANY(ARRAY(SELECT file_key FROM due)) AND (SELECT count(*) FROM downloads) >= 0
        ORDER BY file_key COLLATE "C", index_root_id FOR UPDATE),
    gone_left AS (
        DELETE FROM cortex_left_files WHERE file_key = ANY(ARRAY(SELECT file_key FROM held_left)) AND (SELECT count(*) FROM held_left) >= 0
        RETURNING 1),
    ${deleteSeenSql("due", "(SELECT count(*) FROM gone_left) >= 0", "FOR UPDATE")}
    SELECT count(*)::int AS erased FROM due`;

/**
 * Erase what the harness knows about the keys that the host calls gone, and give the count of the erased keys. A key
 * counts only while it is kept for the index root and no index root lists it: its words, also those of a step, its
 * download row, its left files of each index root, and its kept key go in one statement. A kept key that a write keeps
 * again while the statement runs stays, thus the next look asks about it again.
 */
export function eraseGoneKeys(q: Querier, indexRootId: string, gone: readonly string[]): ResultAsync<number, DbError> {
    return eachPage([...new Set(gone.filter(isFileKey))], (page) =>
        tryMutation("unlistedKeys.erase", async () => {
            const { rows } = await q.query<{ erased: number }>({ text: ERASE_GONE, values: [indexRootId, page] });
            return presentFirst(rows, "the count of the gone keys").erased;
        }),
    ).map(sumOf);
}
