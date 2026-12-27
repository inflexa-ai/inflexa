/**
 * The rights on words: the one rule of each read of the words about files, groups, and dimensions. A file that a
 * protected index root of the view lists shows its name only, also where an open index root lists its key too. The read
 * decides, not the write: the stored words stay, and they show again when the index root is open again.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { tryQuery, type DbError } from "../lib/db-result.js";
import { presentGet } from "../lib/present.js";
import type { Querier } from "./db.js";

/** Whether the index roots of a view open a file, as SQL over one row. */
export type ListingSql = {
    /** The file key of the row, `NULL` for an output with no key. */
    readonly key: string;
    /** Whether an open, and whether a protected index root of the view lists the key. */
    readonly openListed: string;
    readonly protectedListed: string;
    /** For a row with no key: whether the outputs of its analysis are open in the view. */
    readonly openWithNoKey: string;
};

/**
 * The rights on words, the one rule of each read, as a condition on one row. With no
 * `writer` it says whether the view reads the file, thus its columns. With `writer`, the alias of a row of
 * `cortex_file_notes` and the `text[]` of the analyses that the view names, it says whether the view reads those words.
 */
export function rightsSql({ key, openListed, protectedListed, openWithNoKey }: ListingSql, writer?: { readonly note: string; readonly named: string }): string {
    const file = `CASE WHEN ${key} IS NULL THEN ${openWithNoKey} ELSE ${openListed} AND NOT ${protectedListed} END`;
    if (writer === undefined) return `(${file})`;
    const conditions = [
        file,
        // Card C100: the words of an analysis need a view that names it. A person can remove this line, and no data changes.
        `${writer.note}.analysis_id IS NULL OR ${writer.note}.analysis_id = ANY(${writer.named})`,
    ];
    return conditions.map((condition) => `(${condition})`).join(" AND ");
}

/**
 * A set of keys as one `jsonb` object in the column `keys`, from `from`. The test of a row is one lookup with `?`, thus
 * no plan compares a set with each row, also with no statistics.
 */
export function keySetSql(key: string, from: string): string {
    return `SELECT COALESCE(jsonb_object_agg(${key}, 1) FILTER (WHERE ${key} IS NOT NULL), '{}') AS keys FROM ${from}`;
}

/**
 * Whether the listed file `alias`, whose key a protected index root of the view lists, can be a member of any group of its
 * index root: it has no group, and no profile described it on its own. Then each group of that index root is shut. A listed
 * file with no key is no such case: the host gives a file one key that stays through each move, thus it was never in a
 * protected drive.
 */
export function anyGroupSql(alias: string): string {
    // A key has at most one note. A scalar subquery is one probe of that key for each row, where `NOT EXISTS` can become a
    // hash of all notes.
    return `${alias}.group_key IS NULL AND (SELECT n.index_root_id FROM cortex_file_notes n WHERE n.file_key = ${alias}.file_key AND n.target = 'item') IS NULL`;
}

export type ViewRoot = { readonly indexRootId: string; readonly protected: boolean };

export type AskedItem =
    | { readonly id: string; readonly kind: "group" }
    /** A file or a dataset. `path` is below the index root. */
    | { readonly id: string; readonly kind: "file"; readonly path: string; readonly fileKey: string | null };

export type AskedProfile = { readonly indexRootId: string; readonly items: readonly AskedItem[] };

/** The parts of a stored profile that the view does not read. `items` holds ids. */
export type ShutParts = { readonly overview: boolean; readonly items: ReadonlySet<string> };

/**
 * The shut parts of the asked index roots that the view has open, as one statement: a row for each shut item, and a row
 * with no id for each shut overview. `$1` the items, `$2` the open and `$3` the protected index roots of the view, and
 * with a protected one `$4` the asked index roots.
 *
 * A file takes the key that it has, else the key of the listed file at its path, and {@link rightsSql} decides it by the
 * index roots that list the key. A file with no key at all is open, but a folder is shut when a listed file below it has a
 * key of a protected index root, which only the probe of the range of its paths finds.
 */
function shutPartsSql(hasProtected: boolean): string {
    const isShut = (key: string): string => `(SELECT keys FROM shut) ? ${key}`;
    const openBelow = `NOT EXISTS (
        SELECT FROM cortex_listed_files b
        WHERE b.index_root_id = f.index_root_id AND b.path >= f.path || '/' AND b.path < f.path || '0' AND ${isShut("b.file_key")})`;
    const ofItem: ListingSql = {
        key: "f.key",
        openListed: "k.listed_in && $2::text[]",
        protectedListed: "k.listed_in && $3::text[]",
        openWithNoKey: hasProtected ? openBelow : "true",
    };
    const files = `SELECT f.index_root_id, f.id
        FROM (SELECT i.index_root_id, i.id, i.path,
                     COALESCE(i.file_key, (SELECT l.file_key FROM cortex_listed_files l WHERE l.index_root_id = i.index_root_id AND l.path = i.path)) AS key
              FROM items i WHERE i.kind = 'file' OFFSET 0) AS f
        CROSS JOIN LATERAL (SELECT ARRAY(SELECT o.index_root_id FROM cortex_listed_files o WHERE o.file_key = f.key) AS listed_in OFFSET 0) AS k
        WHERE NOT ${rightsSql(ofItem)}`;
    const items = `items AS MATERIALIZED (
        SELECT * FROM json_to_recordset($1::json) AS r(index_root_id text, id text, kind text, path text, file_key text))`;
    if (!hasProtected) return `WITH ${items} ${files}`;
    // `hit` holds the listed files of the asked index roots whose key a protected one lists. A group and an overview speak
    // for these files.
    return `WITH ${items},
        shut AS MATERIALIZED (
            ${keySetSql("s.file_key", "cortex_listed_files s WHERE s.index_root_id = ANY($3::text[])")}),
        hit AS MATERIALIZED (
            SELECT h.index_root_id, h.group_key, ${anyGroupSql("h")} AS any_group FROM cortex_listed_files h
            WHERE h.index_root_id = ANY($4::text[]) AND ${isShut("h.file_key")}),
        grouped AS MATERIALIZED (
            ${keySetSql("g.index_root_id || chr(10) || g.group_key", "hit AS g")}),
        all_shut AS MATERIALIZED (
            ${keySetSql("a.index_root_id", "hit AS a WHERE a.any_group")})
        SELECT DISTINCT index_root_id, NULL::text AS id FROM hit
        UNION ALL
        SELECT i.index_root_id, i.id FROM items i
        WHERE i.kind = 'group'
          AND ((SELECT keys FROM all_shut) ? i.index_root_id OR (SELECT keys FROM grouped) ? (i.index_root_id || chr(10) || i.id))
        UNION ALL
        ${files}`;
}

/**
 * The shut parts of each asked stored profile for the view, one entry for each asked index root. An index root that the
 * view protects, or does not have, has each of its parts shut. One that the view names as open and as protected is
 * protected. Else:
 *
 * - a file or a dataset is shut unless an open index root of the view lists its key and no protected one does, and one
 *   with no key is open, but not a folder with a listed file below it that a protected index root lists too;
 * - a group, whose id is its group key, is shut when one of its listed files has a key that a protected index root lists, and
 *   each group of an index root with such a file that {@link anyGroupSql} names;
 * - the overview is shut when any listed file of the index root has one.
 *
 * It sends one statement, and none when the view has no asked index root open.
 */
export function queryShutParts(
    q: Querier,
    viewRoots: readonly ViewRoot[],
    asked: readonly AskedProfile[],
): ResultAsync<ReadonlyMap<string, ShutParts>, DbError> {
    const protectedIds = new Set(viewRoots.filter((viewRoot) => viewRoot.protected).map(({ indexRootId }) => indexRootId));
    const openIds = new Set(viewRoots.map(({ indexRootId }) => indexRootId).filter((id) => !protectedIds.has(id)));
    const answer = new Map<string, { overview: boolean; readonly items: Set<string> }>();
    const askedOpen = new Set<string>();
    const rows: Record<string, unknown>[] = [];
    for (const { indexRootId, items } of asked) {
        const isOpen = openIds.has(indexRootId);
        const parts = answer.get(indexRootId) ?? { overview: !isOpen, items: new Set<string>() };
        answer.set(indexRootId, parts);
        if (isOpen) askedOpen.add(indexRootId);
        for (const item of items) {
            if (!isOpen) parts.items.add(item.id);
            else if (item.kind === "group") rows.push({ index_root_id: indexRootId, id: item.id, kind: item.kind });
            else rows.push({ index_root_id: indexRootId, id: item.id, kind: item.kind, path: item.path, file_key: item.fileKey });
        }
    }
    if (askedOpen.size === 0) return okAsync(answer);
    const hasProtected = protectedIds.size > 0;
    return tryQuery("wordRights.queryShutParts", async () => {
        const { rows: shut } = await q.query<{ index_root_id: string; id: string | null }>({
            text: shutPartsSql(hasProtected),
            values: [JSON.stringify(rows), [...openIds], [...protectedIds], ...(hasProtected ? [[...askedOpen]] : [])],
        });
        for (const { index_root_id, id } of shut) {
            const parts = presentGet(answer, index_root_id, "the asked index root of a shut part");
            if (id === null) parts.overview = true;
            else parts.items.add(id);
        }
        return answer;
    });
}
