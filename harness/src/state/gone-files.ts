/**
 * The cleanup of the words and the download rows of files that the host no longer has: the marks of `cortex_gone_files`,
 * one for each organization and key. A look that lists a key deletes each mark of it in the statement that writes its
 * row (`listed-files.ts`, `recordStoredFiles`). A region stays.
 *
 * A look that is not committed shows no row to a cleanup, and it deletes no mark that is not there yet, thus a cleanup
 * can mark a key that the look lists. Each cleanup starts with the delete of the marks of the listed keys, and of the
 * marks of the keys with nothing to delete ({@link readUnlistedKeys}). One case stays: a key that leaves the listing
 * again before the next cleanup keeps such a mark, thus its words can go up to one interval of the cleanup before 30 days.
 *
 * Order of the row locks. {@link recordGoneAnswer} takes one advisory lock, thus one cleanup runs at a time. Then it
 * takes all marks of the asked keys, of each organization, by `file_key COLLATE "C"` and organization, the order of each
 * writer of marks, then the words and the download rows, each by key, in one
 * statement of the shape that a removal of a drive has, thus both take the two tables in one order. The same statement
 * takes the left files of these keys last, by key and index root. A look
 * and `recordStoredFiles` take their marks before a word that the cleanup can delete, and a look before a left file,
 * thus the mark is the row that orders a cleanup and a look of one key.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import type { Querier } from "./db.js";
import { isFileKey, ITEM_PAGE_ROWS } from "./file-rows.js";

/** The key of the advisory lock of the cleanup. */
const CLEANUP_LOCK = 5_220_933;

/** The age of a mark after which a second answer that the key is gone deletes. */
const GONE_DAYS = 30;

function unlisted(key: string): string {
    return `NOT EXISTS (SELECT FROM cortex_listed_files l WHERE l.file_key = ${key})`;
}

/**
 * A join that gives `name.hit` when `table` has a row of the key. The `LIMIT` keeps it one probe of the key for each
 * outer row: as an `EXISTS`, the planner can hash or scan the whole table.
 */
function probe(table: string, key: string, name: string): string {
    return `LEFT JOIN LATERAL (SELECT true AS hit FROM ${table} p WHERE p.file_key = ${key} LIMIT 1) AS ${name} ON true`;
}

/**
 * The first keys of a table after `$1` that no index root lists. With no statistics the planner expects few keys to pass,
 * and can read and sort the whole table for each page. Thus the probe is a scalar subquery with `IS NOT TRUE`, not the
 * join of {@link probe}, and the limit is a subquery: for a limit with no known value, the planner plans for a tenth of
 * the rows, and walks the key index.
 */
function unlistedKeysOf(table: "cortex_file_notes" | "cortex_downloads" | "cortex_left_files"): string {
    return `(SELECT t.file_key FROM ${table} t
        WHERE t.file_key > $1 AND (SELECT true FROM cortex_listed_files p WHERE p.file_key = t.file_key LIMIT 1) IS NOT TRUE
        ORDER BY t.file_key LIMIT (SELECT ${ITEM_PAGE_ROWS}))`;
}

const UNLISTED_KEYS = `SELECT k.file_key
    FROM (${unlistedKeysOf("cortex_file_notes")} UNION ${unlistedKeysOf("cortex_downloads")} UNION ${unlistedKeysOf("cortex_left_files")}) AS k
    ORDER BY k.file_key LIMIT ${ITEM_PAGE_ROWS}`;

/**
 * The delete of each mark, of each organization, whose key an index root lists, or whose key has no words, no download
 * row, and no left file, thus nothing that a cleanup can delete.
 */
const UNMARK_DONE = `WITH marked AS (
        SELECT g.file_key FROM cortex_gone_files g
        ${probe("cortex_listed_files", "g.file_key", "listed")}
        ${probe("cortex_file_notes", "g.file_key", "noted")}
        ${probe("cortex_downloads", "g.file_key", "downloaded")}
        ${probe("cortex_left_files", "g.file_key", "departed")}
        WHERE listed.hit OR (noted.hit IS NULL AND downloaded.hit IS NULL AND departed.hit IS NULL)
        ORDER BY g.file_key COLLATE "C", g.organization_id FOR UPDATE OF g)
    DELETE FROM cortex_gone_files WHERE file_key = ANY(ARRAY(SELECT file_key FROM marked))`;

/**
 * The next page of the keys after `after` that have words, a download row, or a left file and that no index root lists, in order. A
 * page shorter than {@link ITEM_PAGE_ROWS} is not always the last one, thus read until a page is empty.
 *
 * The first page, `after` `null`, starts a cleanup: it deletes the marks of the listed keys before it reads. The delete
 * is here, because a cleanup with no key to ask about records no answer.
 */
export function readUnlistedKeys(q: Querier, after: string | null): ResultAsync<string[], DbError> {
    const unmarked = after === null ? tryMutation("goneFiles.unmarkDone", () => q.query({ text: UNMARK_DONE })).map(() => undefined) : okAsync(undefined);
    return unmarked.andThen(() =>
        tryQuery("goneFiles.readUnlisted", async () => {
            // The check of each table refuses an empty key, and `''` sorts before each other text.
            const { rows } = await q.query<{ file_key: string }>({ text: UNLISTED_KEYS, values: [after ?? ""] });
            return rows.map((row) => row.file_key);
        }),
    );
}

/**
 * The delete of what the harness knows about the keys `$1`, whose marks the transaction holds. A key that an index root
 * lists by now keeps all. It is a statement after the lock of the marks, thus it sees the row of a look that the lock
 * waited for.
 */
const DELETE_GONE = `WITH due AS (SELECT k.file_key FROM unnest($1::text[]) AS k(file_key) WHERE ${unlisted("k.file_key")}),
    held_words AS (
        SELECT n.file_key FROM cortex_file_notes n WHERE n.file_key = ANY(ARRAY(SELECT file_key FROM due))
        ORDER BY n.file_key COLLATE "C" FOR UPDATE),
    words AS (DELETE FROM cortex_file_notes n USING held_words h WHERE n.file_key = h.file_key RETURNING 1),
    held_downloads AS (
        SELECT d.file_key FROM cortex_downloads d WHERE d.file_key = ANY(ARRAY(SELECT file_key FROM due)) AND (SELECT count(*) FROM words) >= 0
        ORDER BY d.file_key COLLATE "C" FOR UPDATE),
    downloads AS (DELETE FROM cortex_downloads d USING held_downloads h WHERE d.file_key = h.file_key RETURNING 1),
    held_left AS (
        SELECT l.index_root_id, l.file_key FROM cortex_left_files l WHERE l.file_key = ANY(ARRAY(SELECT file_key FROM due))
          AND (SELECT count(*) FROM downloads) >= 0
        ORDER BY l.file_key COLLATE "C", l.index_root_id FOR UPDATE),
    gone_left AS (DELETE FROM cortex_left_files l USING held_left h WHERE l.index_root_id = h.index_root_id AND l.file_key = h.file_key),
    marks AS (DELETE FROM cortex_gone_files WHERE file_key = ANY(ARRAY(SELECT file_key FROM due)))
    SELECT count(*)::int AS deleted FROM due`;

/**
 * Record the answer of the host of one organization about the keys `asked`, in one transaction. A key of `gone` that was
 * not asked counts for nothing. The marks of the organization on the other asked keys go. A gone key with no mark of
 * the organization gets one, with the time of the database. A gone key whose mark is at least 30 days old loses its
 * words, its download row, its left files, and each mark.
 */
export function recordGoneAnswer(
    pool: Connectable,
    organizationId: string,
    { asked, gone }: { readonly asked: readonly string[]; readonly gone: readonly string[] },
): ResultAsync<{ marked: number; deleted: number }, DbError> {
    const answered = new Set(gone);
    const askedKeys = [...new Set(asked.filter(isFileKey))];
    const goneKeys = askedKeys.filter((key) => answered.has(key));
    const kept = askedKeys.filter((key) => !answered.has(key));
    if (askedKeys.length === 0) return okAsync({ marked: 0, deleted: 0 });

    return withTransaction(pool, "goneFiles.record", (client) =>
        tryMutation("goneFiles.record", async () => {
            await client.query({ text: "SELECT pg_advisory_xact_lock($1)", values: [CLEANUP_LOCK] });
            // The lock waits for a look that deletes a mark of these keys, thus each later statement sees its listed row.
            await client.query({
                text: `SELECT FROM cortex_gone_files WHERE file_key = ANY($1::text[]) ORDER BY file_key COLLATE "C", organization_id FOR UPDATE`,
                values: [askedKeys],
            });
            await client.query({
                text: "DELETE FROM cortex_gone_files WHERE organization_id = $1 AND file_key = ANY($2::text[])",
                values: [organizationId, kept],
            });
            const { rows: marks } = await client.query<{ file_key: string; old: boolean }>({
                text: `SELECT file_key, gone_since <= clock_timestamp() - make_interval(days => $3) AS old FROM cortex_gone_files
                       WHERE organization_id = $1 AND file_key = ANY($2::text[])
                       ORDER BY file_key COLLATE "C" FOR UPDATE`,
                values: [organizationId, goneKeys, GONE_DAYS],
            });
            const { rowCount } = await client.query({
                text: `INSERT INTO cortex_gone_files (organization_id, file_key)
                       SELECT $1, k.file_key FROM unnest($2::text[]) AS k(file_key) WHERE ${unlisted("k.file_key")}
                       ORDER BY k.file_key COLLATE "C"
                       ON CONFLICT (file_key, organization_id) DO NOTHING`,
                values: [organizationId, goneKeys],
            });
            const old = marks.filter((mark) => mark.old);
            const marked = rowCount ?? 0;
            if (old.length === 0) return { marked, deleted: 0 };
            const { rows } = await client.query<{ deleted: number }>({ text: DELETE_GONE, values: [old.map((row) => row.file_key)] });
            return { marked, deleted: presentFirst(rows, "the count of the gone keys").deleted };
        }),
    );
}
