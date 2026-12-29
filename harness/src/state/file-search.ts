/**
 * The search over the files and the notes that a view holds, as one statement.
 *
 * First come the matches by words: each word of the query is in the name, the path, a column name, or the note of a file,
 * a group, or a dimension. The whole text in the name comes first, then the weakest of the best places of the words gives
 * the order. In an equally good place, a file of an analysis other than the one of the session comes after the rest. Then
 * comes the cosine rank of the notes that have an embedding of the width of the query and are not weak for it. No hit
 * comes twice. A group is one hit.
 *
 * One file gives one hit, at its place now. An output whose key is listed at its own place, its path below the output
 * place of its analysis, is the hit, and that listed row is none. An output whose key is listed only at other places is no
 * hit: the listed rows are. An output whose key no index root of the reach lists is a hit by its name and its path. An
 * output with no key is a hit, and it hides a listed row at its own place.
 *
 * `rightsSql` (`word-rights.ts`) says who reads the words, the title, the kind, and the columns of a file. A file that
 * it does not open matches by its name and its path only, and its hit gives no run, no step, no title of a step, and no
 * thread. A group note of an analysis is open when the analysis is open in the view and no output of the group is
 * protected, and a dimension note when no output of the analysis is. A group note of an index root is open when the index
 * root is open and no protected index root of the reach lists the key of a file of the group, nor of a file of the index
 * root that `anyGroupSql` names, and a dimension note when none lists the key of a file of the index root. A file that
 * left the index root counts here as a file of it (`shutFilesSql`). With a protected index root in the reach, a group
 * note of an index root with no words and a header is open only when the index root lists the file of the header and no
 * protected one lists its key, because a file can keep the group of older words while this note has its header.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { DataProfileVariationPlace } from "../contracts/data-profile.js";
import { FILE_KIND_IDS, type FileKind } from "../contracts/file-notes.js";
import { tryQuery, type DbError } from "../lib/db-result.js";
import { presentAt, presentFirst } from "../lib/present.js";
import { HARNESS_PRIVATE_DIR } from "../lib/private-dir.js";
import type { Querier } from "./db.js";
import type { DatasetKind, ItemOwner } from "./file-rows.js";
import { findWord, sentenceAround, type SearchWord } from "./search-words.js";
import { keySetSql as keySet, rightsSql, shutFilesSql, type ListingSql } from "./word-rights.js";
import { cutText } from "../lib/text.js";

export const FILE_HIT_TYPES = ["output", "output-group", "summary", "synthesis", "project-file", "project-file-group", "dimension"] as const;
export type FileHitType = (typeof FILE_HIT_TYPES)[number];

/** The length of the words that a hit gives. */
export const FILE_HIT_WORDS_CHARS = 400;

/** The most items of a reach within the cost that the spec states. A search past it gives its hits, and the tool logs it. */
export const FILE_SEARCH_BOUND = 50_000;

/** With no lowest similarity, nothing tells a weak note from a near one, thus only the nearest few are hits by meaning. */
const UNMEASURED_SEMANTIC_HITS = 5;

/** The places of a word, the best one first. The statement gives a place as its position here, from 1. */
const PLACES = ["name", "path", "column", "note"] as const;
export type FilePlace = (typeof PLACES)[number];

/** Where one word of the query is in a hit. */
export type WordMatch = {
    /** As the person typed it, or the whole quoted text. */
    readonly word: string;
    /** The best place of the word. */
    readonly place: FilePlace;
    /** The name, the path, the column name, or the sentence of the note. */
    readonly text: string;
    /** `text.slice(start, start + length)` is the part that the word matched. Both 0: the position is not known. */
    readonly start: number;
    readonly length: number;
};

/** 0 for the whole text in the name, else the weakest place of the words. */
export const POSITION_RANKS = [0, 1, 2, 3, 4] as const;
const SEMANTIC_RANK = 5;

/** The place of the outputs of an analysis in an index root. `folder` is `""` for the root of the index root. */
export type OutputPlace = { readonly analysisId: string; readonly indexRootId: string; readonly folder: string };

/**
 * The owners that a search reads, and no other: the caller decides before the search which ones it can read. `outputs`
 * names the places of the analyses that the view knows, at most one for each analysis.
 */
export type FileSearchReach = {
    /** The analysis of the session, `null` for a session with none. */
    readonly ownAnalysisId: string | null;
    readonly analysisIds: readonly string[];
    readonly indexRootIds: readonly string[];
    readonly outputs: readonly OutputPlace[];
    /** The owners of the reach whose notes and column names reach no hit, order, count, or cursor. */
    readonly namesOnly: { readonly analysisIds: readonly string[]; readonly indexRootIds: readonly string[] };
};

/** The position of a match by words in the order of the search. */
export type FileSearchPosition = {
    readonly rank: (typeof POSITION_RANKS)[number];
    readonly key: string;
    readonly ownerId: string;
    readonly ownerKind: ItemOwner["kind"];
    readonly scope: "item" | "group" | "dimension";
};

/**
 * `vector` is the embedding of the query, never an empty array, and its width selects the notes. `minSimilarity` is the
 * lowest cosine similarity of a hit by meaning, or `null` for a model with no such value. With the `vector` `null` only
 * matches by words come, and only then can `after` give the position that the matches must follow.
 */
export type FileSearchQuery = (
    | { readonly vector: readonly number[]; readonly minSimilarity: number | null; readonly after?: never }
    | { readonly vector: null; readonly after?: FileSearchPosition }
) & {
    readonly reach: FileSearchReach;
    /** The words of `searchWordsOf` for the typed text. Empty: no match by words. */
    readonly words: readonly SearchWord[];
    /** `needleOf` the whole typed text. */
    readonly phrase: string;
    readonly limit: number;
    /** Only hits of these types. Absent: each type. */
    readonly types?: readonly FileHitType[];
};

export type FileHit = {
    readonly owner: ItemOwner;
    readonly type: FileHitType;
    /** The path of an item, or the key of a group or a dimension. */
    readonly entry: string;
    /** The title of the own note of an item. `null` for each other hit: the title of a group note never goes to a file. */
    readonly title: string | null;
    /** One for each word of the query, in the typed order. Empty: found by meaning only. */
    readonly why: readonly WordMatch[];
    /** ISO 8601. A listed file: its last change. A written file: its first write. A group or a dimension: `null`. */
    readonly fileTime: string | null;
    /** The cosine similarity of the note of the hit and the query, or `null` for a hit with no embedding to compare. */
    readonly score: number | null;
    readonly origin: {
        readonly runId: string | null;
        readonly stepId: string | null;
        readonly stepTitle: string | null;
        readonly threadId: string | null;
    };
    /** At most {@link FILE_HIT_WORDS_CHARS} characters, the warning included. */
    readonly words: string;
    /** Whose note gives the words: the file or the text itself, or a group. `none` for a hit with no words. */
    readonly descriptionOf: "item" | "group" | "none";
    readonly kind: FileKind | null;
    readonly format: string | null;
    readonly sizeBytes: number | null;
    readonly version: string | null;
    readonly shape: { readonly kind: "file" } | { readonly kind: "dataset"; readonly dataset: DatasetKind; readonly members: number } | null;
    readonly facts:
        | { readonly kind: "group"; readonly name: string; readonly pattern: string; readonly files: number }
        | { readonly kind: "dimension"; readonly name: string; readonly seenIn: readonly DataProfileVariationPlace[] }
        | null;
    /** For a group with a word in a column: the file whose header gave the columns. */
    readonly headerPath: string | null;
};

export type FileSearch = {
    readonly hits: FileHit[];
    /** The count of the outputs and the listed files of the reach, for {@link FILE_SEARCH_BOUND}. */
    readonly items: number;
    /** The position of the last hit, for `after`: only with the `vector` `null`, and only when a match follows that hit. */
    readonly last: FileSearchPosition | null;
};

function outputTypeSql(alias: string): string {
    return `CASE ${alias}.origin WHEN 'run' THEN 'synthesis' ELSE CASE WHEN ${alias}.role = 'summary' THEN 'summary' ELSE 'output' END END`;
}

/** The rule of `isPrivate`: a path below the hidden directory of the harness is no file of a reader. */
function visibleSql(path: string): string {
    return `lower(split_part(${path}, '/', 1)) <> '${HARNESS_PRIVATE_DIR}'`;
}

/** Each ASCII character that is no letter and no digit. */
const SEPARATORS_SQL = String.raw`'[\u0001-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007f]+'`;

/** `splitText` in SQL, with a space before and after the words. The collation "C" of a path lowers only ASCII. */
export function splitSql(text: string): string {
    const cased = String.raw`regexp_replace(${text} COLLATE "default", '([a-z])([A-Z])', '\1 \2', 'g')`;
    return `(' ' || lower(regexp_replace(${cased}, ${SEPARATORS_SQL}, ' ', 'g')) || ' ')`;
}

function lowerSql(text: string): string {
    return `lower(${text} COLLATE "default")`;
}

/**
 * The search as one statement: its text and its values.
 *
 * Directly after a mass write the statistics do not know the owners, the planner then expects one row for a set, and it
 * reads the other side of a join one time for each row of the set. Thus the two large joins, of the listed files with
 * the outputs and of these rows with their words, are full joins, which are a hash or a merge and never a nested loop.
 * The protected keys (`shut`), the keys of the outputs that no index root of the reach lists (`unlisted`), and the
 * shielded notes (`shielded`, `shielded_roots`) are each one `jsonb` object, and the test of a row is one key lookup with `?`. Two sets meet by
 * `EXCEPT` or `UNION`, which are a hash or a sort and never a nested loop. Each other partner of a join is a table with
 * an index on the joined columns.
 *
 * `found` holds each file, group note, and dimension note of the reach that can
 * be a hit: with a `rank` for a match by words, and with a `distance` for an open note with an embedding of the width of
 * the query. It keeps the distance, not the embedding, thus no sort and no hash holds a vector. `worded` takes at most
 * `limit` of the matches. With no vector it takes them after the position of `after`. Each distance is then NULL, thus the
 * position holds no distance, and the statement reads one match past `limit` to show whether a match follows the page.
 *
 * With a vector, `semantic` reads only the rows with no `rank`, thus it gives no match by words, also none past the limit
 * of `worded`. `worded` leaves half of the limit, without the fraction, to `semantic`, or fewer places when `semantic`
 * has fewer rows. `semantic` drops the weak notes before its limit, thus the matches by words take their places.
 */
export function fileSearchStatement(query: FileSearchQuery): { readonly text: string; readonly values: unknown[] } {
    const values: unknown[] = [];
    const param = (value: unknown): string => {
        values.push(value);
        return `$${values.length}`;
    };
    const { reach } = query;
    const roots = `${param([...reach.indexRootIds])}::text[]`;
    const limit = `${param(query.vector === null ? query.limit + 1 : query.limit)}::int`;
    const analyses = `${param([...reach.analysisIds])}::text[]`;

    const hiddenAnalyses = new Set(reach.namesOnly.analysisIds);
    const hiddenRoots = new Set(reach.namesOnly.indexRootIds);
    const openAnalysisIds = reach.analysisIds.filter((id) => !hiddenAnalyses.has(id));
    const openAnalyses = `${param(openAnalysisIds)}::text[]`;
    const openRoots = `${param(reach.indexRootIds.filter((id) => !hiddenRoots.has(id)))}::text[]`;
    const shutRootIds = reach.indexRootIds.filter((id) => hiddenRoots.has(id));

    const withs: string[] = [];
    // A key splits one way, because at most its last part can hold a line break: the tables and the checked project view
    // bar it from each other part. A part that is NULL gives no key.
    const keyOf = (...parts: string[]): string => `(${parts.join(" || chr(10) || ")})`;
    const inSet = (set: string, key: string): string => `(SELECT keys FROM ${set}) ? ${key}`;

    if (shutRootIds.length > 0) {
        withs.push(`shut AS MATERIALIZED (
            ${keySet("f.file_key", `cortex_listed_files f WHERE f.index_root_id = ANY(${param(shutRootIds)}::text[])`)})`);
    }
    const isShut = (key: string): string => (shutRootIds.length === 0 ? "false" : inSet("shut", key));

    const rootIds = new Set(reach.indexRootIds);
    const analysisIds = new Set(reach.analysisIds);
    const places = reach.outputs.filter((place) => analysisIds.has(place.analysisId) && rootIds.has(place.indexRootId));
    let placeRoot = "NULL::text";
    let placePath = "NULL::text";
    if (places.length > 0) {
        const place = `${param(JSON.stringify(Object.fromEntries(places.map((one) => [one.analysisId, one]))))}::jsonb -> o.analysis_id`;
        placeRoot = `${place} ->> 'indexRootId'`;
        placePath = `CASE WHEN ${place} ->> 'folder' = '' THEN o.path ELSE (${place} ->> 'folder') || '/' || o.path END`;
    }
    withs.push(`outs AS MATERIALIZED (
        SELECT o.analysis_id, o.path, o.file_key, o.group_key, o.columns, o.origin, o.role, ${placeRoot} AS root, ${placePath} AS place_path
        FROM cortex_outputs o WHERE o.analysis_id = ANY(${analyses}))`);
    // The keys of the outputs that no index root of the reach lists. No fact of an output row says it, thus no index
    // finds them. The set is read only for an output with no listed row at its own place, and for a group note.
    withs.push(`unlisted AS MATERIALIZED (
        ${keySet(
            "c.key",
            `(SELECT file_key FROM outs WHERE file_key IS NOT NULL
              EXCEPT
              SELECT f.file_key FROM cortex_listed_files f WHERE f.index_root_id = ANY(${roots})) AS c(key)`,
        )})`);
    const ofOutput: ListingSql = {
        key: "o.file_key",
        openListed: `NOT (${inSet("unlisted", "o.file_key")})`,
        protectedListed: isShut("o.file_key"),
        openWithNoKey: `o.analysis_id = ANY(${openAnalyses})`,
    };
    // A note row holds no listing, thus the protected files of an owner give its protected notes: the group of each one,
    // and each dimension of an owner that has one. `whole` also gives each group of an owner.
    const ownersOf = (files: string): string => `ANY(ARRAY(SELECT DISTINCT owner_id FROM ${files}))`;
    const shieldOf = (set: string, files: string, kind: ItemOwner["kind"], whole?: string): string => `${set} AS MATERIALIZED (
            ${keySet(
                keyOf("k.owner_id", "k.target", "k.key"),
                `(SELECT owner_id, 'group' AS target, group_key AS key FROM ${files}
                  UNION
                  SELECT d.owner_id, d.target, d.key FROM cortex_group_notes d
                  WHERE d.owner_kind = '${kind}' AND d.target = 'dimension' AND d.owner_id = ${ownersOf(files)}${
                      whole === undefined
                          ? ""
                          : `
                  UNION
                  SELECT d.owner_id, d.target, d.key FROM cortex_group_notes d
                  WHERE d.owner_kind = '${kind}' AND d.target = 'group' AND d.owner_id = ${ownersOf(whole)}`
                  }) AS k`,
            )})`;
    if (openAnalysisIds.length > 0) {
        withs.push(`shielded_items AS (
            SELECT o.analysis_id AS owner_id, o.group_key FROM outs o WHERE o.analysis_id = ANY(${openAnalyses}) AND NOT ${rightsSql(ofOutput)})`);
        withs.push(shieldOf("shielded", "shielded_items", "analysis"));
    }
    // With no protected index root in the reach, no file of an open one is protected, and the statement reads none.
    if (shutRootIds.length > 0) {
        withs.push(`shielded_files AS (
            SELECT f.index_root_id AS owner_id, f.group_key, f.any_group FROM (${shutFilesSql(openRoots, isShut)}) AS f)`);
        withs.push(shieldOf("shielded_roots", "shielded_files", "index_root", "shielded_files WHERE any_group"));
    }
    const openGroup = (alias: string): string => {
        const noteKey = keyOf(`${alias}.owner_id`, `${alias}.target`, `${alias}.key`);
        const shielded = shutRootIds.length === 0 ? "" : ` AND NOT ${inSet("shielded_roots", noteKey)}`;
        // A dimension note has no header. A scalar subquery is one probe of the primary key for each group, and a listed
        // file with no key is in no protected index root.
        const header =
            shutRootIds.length === 0
                ? ""
                : ` AND (${alias}.words IS NOT NULL OR ${alias}.header_path IS NULL OR (
                        SELECT true FROM cortex_listed_files hf
                        WHERE hf.index_root_id = ${alias}.owner_id AND hf.path = ${alias}.header_path AND (${isShut("hf.file_key")}) IS NOT TRUE) IS NOT NULL)`;
        const ofRoot = `(${alias}.owner_kind = 'index_root' AND ${alias}.owner_id = ANY(${openRoots})${shielded}${header})`;
        if (openAnalysisIds.length === 0) return ofRoot;
        return `(${ofRoot} OR (${alias}.owner_kind = 'analysis' AND ${alias}.owner_id = ANY(${openAnalyses})
                  AND NOT ${inSet("shielded", noteKey)}))`;
    };

    const types = query.types === undefined ? null : `${param([...query.types])}::text[]`;
    const noteType = `CASE n.target WHEN 'group' THEN CASE WHEN n.run_id IS NULL THEN 'project-file-group' ELSE 'output-group' END
                                    WHEN 'dimension' THEN 'dimension' END`;
    const noteText = (alias: string): string => `concat_ws(chr(10), ${alias}.words, ${alias}.watch_out)`;

    const vector = query.vector === null ? null : `${param(`[${query.vector.join(",")}]`)}::vector`;
    // The `CASE` compares no two vectors of different widths. A row with no note gives NULL.
    const distanceOf = (alias: string): string =>
        vector === null ? "NULL::float8" : `CASE WHEN vector_dims(${alias}.embedding) = vector_dims(${vector}) THEN ${alias}.embedding <=> ${vector} END`;

    const words = query.words.map(({ longest, needle }) => ({ longest: `${param(longest)}::text`, needle: `${param(needle)}::text` }));
    type Word = (typeof words)[number];
    const typed = (type: string): string => (types === null ? "true" : `${type} = ANY(${types})`);
    // The listed files and the outputs meet in one join. A pair is an output at its own place: the output is the hit and
    // the listed row is none. An output with no key also takes each listed row at its place, and its hit comes from the
    // branch below. A full join is a hash or a merge, never a nested loop, thus it needs no statistics.
    const placed = `SELECT COALESCE(o.analysis_id, f.index_root_id) AS owner_id,
                           CASE WHEN o.analysis_id IS NULL THEN 'index_root' ELSE 'analysis' END AS owner_kind,
                           COALESCE(o.path, f.path) AS key, COALESCE(o.file_key, f.file_key) AS file_key,
                           CASE WHEN o.analysis_id IS NULL THEN f.columns ELSE o.columns END AS columns,
                           f.path IS NOT NULL AS listed,
                           CASE WHEN o.analysis_id IS NULL THEN 'project-file' ELSE ${outputTypeSql("o")} END AS type
                    FROM (SELECT index_root_id, path, file_key, columns FROM cortex_listed_files WHERE index_root_id = ANY(${roots})) AS f
                    FULL JOIN outs o ON o.root = f.index_root_id AND o.place_path = f.path AND (o.file_key IS NULL OR o.file_key = f.file_key)
                    WHERE o.analysis_id IS NULL
                       OR (o.file_key IS NOT NULL AND CASE WHEN f.path IS NULL THEN ${inSet("unlisted", "o.file_key")} ELSE true END)`;
    const ofPlaced: ListingSql = {
        key: "p.file_key",
        openListed: "p.listed",
        protectedListed: isShut("p.file_key"),
        openWithNoKey: `p.owner_id = ANY(${openRoots})`,
    };
    // For a row that has the file rule in `is_open`.
    const judged: ListingSql = { key: "t.file_key", openListed: "t.is_open", protectedListed: "false", openWithNoKey: "t.is_open" };
    // A `CASE`, not an `AND`: only it splits no text before the cheap test, and the split costs much more.
    const holds = (text: string, lowered: string, { longest, needle }: Word): string =>
        `CASE WHEN strpos(${lowered}, ${longest}) > 0 THEN strpos(${splitSql(text)}, ${needle}) > 0 END`;
    // The joined names of the columns are the cheap test: only a row that passes it reads each name alone.
    const placeOf = (word: Word): string =>
        `CASE WHEN ${holds("f.name", "f.name_lower", word)} THEN 1
              WHEN ${holds("f.path", "f.path_lower", word)} THEN 2
              WHEN CASE WHEN strpos(f.columns_lower, ${word.longest}) > 0
                        THEN EXISTS (SELECT FROM unnest(f.columns) AS c(name) WHERE ${holds("c.name", lowerSql("c.name"), word)}) END THEN 3
              WHEN ${holds("f.note", "f.note_lower", word)} THEN 4 END`;
    const somewhere =
        words.length === 0
            ? "false"
            : words
                  .map(
                      ({ longest }) =>
                          `(strpos(l.name_lower, ${longest}) > 0 OR strpos(l.path_lower, ${longest}) > 0 OR strpos(l.columns_lower, ${longest}) > 0 OR strpos(l.note_lower, ${longest}) > 0)`,
                  )
                  .join(" AND ");
    const phrase = `${param(query.phrase)}::text`;
    const weakest = ["1", ...words.map((_, index) => `p.places[${index + 1}]`)].join(", ");
    // The name of an item is the last part of its path, which the path holds, thus only a row that passes derives it.
    const itemName = `COALESCE(l.name, regexp_replace(l.path, '^.*/', ''))`;

    // The row comparison takes the collation of each column, the collation of the `ORDER BY`: "C" for `key`.
    const { after } = query;
    const { ownAnalysisId } = reach;
    const isOther = (kind: ItemOwner["kind"], id: string): boolean => kind === "analysis" && ownAnalysisId !== null && id !== ownAnalysisId;
    const afterPosition =
        after === undefined
            ? ""
            : `AND (rank, other, key, owner_id, owner_kind, scope) > (${param(after.rank)}::int, ${param(isOther(after.ownerKind, after.ownerId))}::boolean,
                   ${param(after.key)}::text, ${param(after.ownerId)}::text, ${param(after.ownerKind)}::text, ${param(after.scope)}::text)`;
    const other = ownAnalysisId === null ? "false" : `p.owner_kind = 'analysis' AND p.owner_id <> ${param(ownAnalysisId)}::text`;
    // Each `OFFSET 0` keeps a level apart, thus a lower text, a name, and a place are computed one time for each row.
    withs.push(`found AS MATERIALIZED (
            SELECT p.owner_id, p.owner_kind, p.scope, p.key, p.file_key, p.is_open, p.noted,
                   CASE WHEN num_nulls(VARIADIC p.places) < 1
                        THEN CASE WHEN strpos(${splitSql("p.name")}, ${phrase}) > 0 THEN 0 ELSE GREATEST(${weakest}) END END AS rank,
                   p.distance, p.places, ${other} AS other
            FROM (
                SELECT f.owner_id, f.owner_kind, f.scope, f.key, f.file_key, f.is_open, f.noted, f.name, f.distance,
                       CASE WHEN f.candidate THEN ARRAY[${words.map(placeOf).join(", ")}]::int[] END AS places
                FROM (
                    SELECT l.owner_id, l.owner_kind, l.scope, l.key, l.file_key, l.is_open, l.noted, l.path, l.columns, l.note, l.distance, l.path_lower, l.columns_lower, l.note_lower,
                           (${somewhere}) AS candidate, ${itemName} AS name, ${lowerSql(itemName)} AS name_lower
                    FROM (
                        SELECT t.owner_id, t.owner_kind, t.scope, t.key, t.file_key, t.is_open, t.noted, t.name, t.path, t.columns, t.note, t.distance,
                               ${lowerSql("t.name")} AS name_lower, ${lowerSql("t.path")} AS path_lower,
                               ${lowerSql("array_to_string(t.columns, chr(10))")} AS columns_lower, ${lowerSql("t.note")} AS note_lower
                        FROM (
                            -- The words of each listed key of the reach, one time. The full join is a hash or a merge, never a
                            -- nested loop, and its hash holds the distance, not the vector. Each \`OFFSET 0\` keeps a level: without
                            -- the outer one the last test makes the join a left join.
                            SELECT * FROM (
                                SELECT t.owner_id, t.owner_kind, 'item' AS scope, t.key, NULL::text AS name, t.key AS path,
                                       CASE WHEN t.is_open THEN t.columns END AS columns, ${noteText("n")} AS note, n.distance,
                                       t.file_key, t.is_open, n.words IS NOT NULL AS noted
                                FROM (SELECT p.*, ${rightsSql(ofPlaced)} AS is_open
                                      FROM (${placed} OFFSET 0) AS p
                                      WHERE ${visibleSql("p.key")} AND ${typed("p.type")}
                                      OFFSET 0) AS t
                                FULL JOIN (SELECT m.file_key, m.analysis_id, m.words, m.watch_out, ${distanceOf("m")} AS distance
                                           FROM cortex_file_notes m
                                           WHERE m.file_key = ANY(ARRAY(SELECT file_key FROM cortex_listed_files
                                                                        WHERE index_root_id = ANY(${roots}) AND file_key IS NOT NULL))) AS n
                                    ON n.file_key = t.file_key AND ${rightsSql(judged, { note: "n", named: analyses })}
                                OFFSET 0) AS k
                            WHERE k.owner_id IS NOT NULL
                            UNION ALL
                            -- The words of an output with no key hang on the output.
                            SELECT t.analysis_id, 'analysis', 'item', t.path, NULL, t.path,
                                   CASE WHEN t.is_open THEN t.columns END, ${noteText("u")}, ${distanceOf("u")},
                                   NULL, t.is_open, u.words IS NOT NULL
                            FROM (SELECT o.analysis_id, o.path, o.file_key, o.columns, ${rightsSql(ofOutput)} AS is_open
                                  FROM outs o
                                  WHERE o.file_key IS NULL AND ${visibleSql("o.path")} AND ${typed(outputTypeSql("o"))}
                                  OFFSET 0) AS t
                            LEFT JOIN cortex_file_notes u ON u.analysis_id = t.analysis_id AND u.path = t.path AND ${rightsSql(judged, { note: "u", named: analyses })}
                            UNION ALL
                            SELECT n.owner_id, n.owner_kind, n.target, n.key, n.name, n.pattern,
                                   CASE n.target WHEN 'group' THEN n.header_columns
                                        ELSE ARRAY(SELECT s.place ->> 'column' FROM jsonb_array_elements(n.seen_in) WITH ORDINALITY AS s(place, at) ORDER BY s.at) END,
                                   ${noteText("n")}, ${distanceOf("n")}, NULL, true, false
                            FROM cortex_group_notes n
                            WHERE ${openGroup("n")} AND ${visibleSql("n.key")}
                              AND ${typed(noteType)}
                        ) AS t
                        OFFSET 0
                    ) AS l
                    WHERE (${somewhere})${vector === null ? "" : " OR l.distance IS NOT NULL"}
                    OFFSET 0
                ) AS f
                OFFSET 0
            ) AS p)`);
    // A hit by meaning has no `other`: its order is the similarity alone.
    const order = "ORDER BY rank, distance, key, owner_id, owner_kind, scope";
    const wordsOrder = "ORDER BY rank, other, distance, key, owner_id, owner_kind, scope";
    const matched = "SELECT owner_id, owner_kind, scope, key, file_key, is_open, noted, rank, distance, places, other FROM found WHERE rank IS NOT NULL";

    if (query.vector === null) {
        withs.push(`worded AS (
        ${matched}
        ${afterPosition}
        ${wordsOrder}
        LIMIT ${limit})`);
    } else {
        // The bound is on the distance, not on `1 - distance`: that second subtraction rounds, and it can drop a note exactly
        // at the value. The `NaN` distance of a zero vector is above each bound.
        const near = query.minSimilarity === null ? "true" : `o.distance <= 1 - ${param(query.minSimilarity)}::float8`;
        const semanticLimit = query.minSimilarity === null ? `LEAST(${limit}, ${UNMEASURED_SEMANTIC_HITS})` : limit;
        withs.push(`semantic AS (
            SELECT o.owner_id, o.owner_kind, o.scope, o.key, o.file_key, o.is_open, o.noted, ${SEMANTIC_RANK} AS rank, o.distance, NULL::int[] AS places, false AS other
            FROM found o
            WHERE o.rank IS NULL AND o.distance IS NOT NULL AND ${near}
            ${order}
            LIMIT ${semanticLimit})`);
        withs.push(`worded AS (
            ${matched}
            ${wordsOrder}
            LIMIT ${limit} - (SELECT LEAST(count(*), ${limit} / 2) FROM semantic))`);
    }
    withs.push(`hits AS (
        SELECT * FROM (SELECT * FROM worded${vector === null ? "" : " UNION ALL SELECT * FROM semantic"}) AS both_parts
        ${wordsOrder}
        LIMIT ${limit})`);

    // A file has its words on its key, else on its output, and a group or a dimension in its own row.
    const first = (column: string): string => `COALESCE(n.${column}, u.${column}, gn.${column})`;
    const cut = (words: string, watchOut: string): string => `left(concat_ws(' Watch out: ', ${words}, ${watchOut}), ${FILE_HIT_WORDS_CHARS + 1})`;
    const statement = `WITH ${withs.join(",\n")}
        SELECT c.items, h.owner_id, h.owner_kind, h.scope, h.key, h.rank, h.places, 1 - h.distance AS score,
               CASE WHEN l.path IS NULL THEN o.origin ELSE 'listed' END AS origin, o.role,
               COALESCE(o.shape, l.shape) AS shape, COALESCE(o.members, l.members) AS members, COALESCE(o.format, l.format) AS format,
               COALESCE(o.size_bytes, l.size_bytes)::text AS size_bytes, l.version,
               CASE WHEN h.is_open THEN o.thread_id END AS thread_id,
               CASE WHEN h.is_open THEN COALESCE(o.columns, l.columns) END AS columns,
               COALESCE(o.created_at, l.modified_at) AS file_time,
               CASE WHEN h.is_open THEN COALESCE(o.run_id, w.run_id, gn.run_id) END AS run_id,
               CASE WHEN h.is_open THEN COALESCE(o.step_id, w.step_id, gn.step_id) END AS step_id,
               CASE WHEN h.is_open THEN COALESCE(o.step_title, w.step_title, gn.step_title) END AS step_title,
               ${first("kind")} AS kind, COALESCE(n.title, u.title) AS title, gn.name, gn.pattern, gn.files, gn.seen_in, gn.header_path, gn.header_columns,
               concat_ws(chr(10), ${first("words")}, ${first("watch_out")}) AS note,
               ${cut(first("words"), first("watch_out"))} AS words, g.kind AS group_kind, ${cut("g.words", "g.watch_out")} AS group_words
        FROM (SELECT ((SELECT count(*) FROM outs)
                      + (SELECT count(*) FROM cortex_listed_files WHERE index_root_id = ANY(${roots})))::int AS items) AS c
        LEFT JOIN hits h ON true
        LEFT JOIN cortex_outputs o ON h.scope = 'item' AND h.owner_kind = 'analysis' AND o.analysis_id = h.owner_id AND o.path = h.key
        LEFT JOIN cortex_listed_files l ON h.scope = 'item' AND h.owner_kind = 'index_root' AND l.index_root_id = h.owner_id AND l.path = h.key
        LEFT JOIN cortex_file_notes n ON h.noted AND n.file_key = h.file_key
        LEFT JOIN cortex_file_notes u ON h.noted AND h.file_key IS NULL AND u.analysis_id = h.owner_id AND u.path = h.key
        LEFT JOIN cortex_group_notes gn ON gn.owner_id = h.owner_id AND gn.owner_kind = h.owner_kind AND gn.target = h.scope AND gn.key = h.key
        LEFT JOIN cortex_group_notes g ON h.is_open AND g.owner_id = h.owner_id AND g.owner_kind = h.owner_kind AND g.target = 'group'
                                        AND g.key = COALESCE(o.group_key, l.group_key) AND ${openGroup("g")}
        LEFT JOIN LATERAL (
            -- The run and the step of a listed file that is an output of an analysis of the view.
            SELECT m.run_id, m.step_id, m.step_title FROM cortex_outputs m
            WHERE l.file_key IS NOT NULL AND m.file_key = l.file_key AND m.analysis_id = ANY(${analyses})
            ORDER BY m.created_at DESC, m.analysis_id, m.path LIMIT 1) AS w ON true
        ORDER BY h.rank, h.other, h.distance, h.key, h.owner_id, h.owner_kind, h.scope`;
    return { text: statement, values };
}

const HitRowSchema = z.object({
    owner_id: z.string(),
    owner_kind: z.enum(["analysis", "index_root"]),
    scope: z.enum(["item", "group", "dimension"]),
    key: z.string(),
    rank: z.number().int().min(0).max(SEMANTIC_RANK),
    places: z.array(z.number().int().min(1).max(PLACES.length)).nullable(),
    score: z.number().nullable(),
    origin: z.enum(["listed", "step", "run", "thread", "analysis"]).nullable(),
    role: z.enum(["output", "summary", "synthesis"]).nullable(),
    shape: z.enum(["file", "zarr", "10x", "indexed", "dicom"]).nullable(),
    members: z.number().int().nullable(),
    format: z.string().nullable(),
    size_bytes: z.string().nullable(),
    version: z.string().nullable(),
    thread_id: z.string().nullable(),
    columns: z.array(z.string()).nullable(),
    file_time: z.date().nullable(),
    run_id: z.string().nullable(),
    step_id: z.string().nullable(),
    step_title: z.string().nullable(),
    kind: z.enum(FILE_KIND_IDS).nullable(),
    title: z.string().nullable(),
    name: z.string().nullable(),
    pattern: z.string().nullable(),
    files: z.number().int().nullable(),
    // Only the harness writes the column, from the places of a variation, thus the shape of each member holds.
    seen_in: z.custom<readonly DataProfileVariationPlace[]>(Array.isArray).nullable(),
    header_path: z.string().nullable(),
    header_columns: z.array(z.string()).nullable(),
    note: z.string(),
    words: z.string(),
    group_kind: z.enum(FILE_KIND_IDS).nullable(),
    group_words: z.string(),
});
type HitRow = z.infer<typeof HitRowSchema>;

function typeOf(row: HitRow): FileHitType {
    if (row.scope === "dimension") return "dimension";
    if (row.scope === "group") return row.run_id === null ? "project-file-group" : "output-group";
    if (row.origin === "listed") return "project-file";
    if (row.origin === "run") return "synthesis";
    return row.role === "summary" ? "summary" : "output";
}

function shapeOf(row: HitRow): FileHit["shape"] {
    if (row.shape === null) return null;
    if (row.shape === "file" || row.members === null) return { kind: "file" };
    return { kind: "dataset", dataset: row.shape, members: row.members };
}

function factsOf(row: HitRow): FileHit["facts"] {
    if (row.scope === "group" && row.name !== null && row.pattern !== null && row.files !== null) {
        return { kind: "group", name: row.name, pattern: row.pattern, files: row.files };
    }
    if (row.scope === "dimension" && row.name !== null && row.seen_in !== null) return { kind: "dimension", name: row.name, seenIn: row.seen_in };
    return null;
}

/** The words of a hit: its own note, or for a file with none the note of its group. */
function wordsOf(row: HitRow): Pick<FileHit, "words" | "descriptionOf" | "kind"> {
    if (row.words !== "") return { words: cutText(row.words, FILE_HIT_WORDS_CHARS), descriptionOf: row.scope === "group" ? "group" : "item", kind: row.kind };
    if (row.group_words !== "") return { words: cutText(row.group_words, FILE_HIT_WORDS_CHARS), descriptionOf: "group", kind: row.group_kind };
    return { words: "", descriptionOf: "none", kind: null };
}

/** The column names of a hit: of the file, of the read header of a group, or of the places of a dimension. */
function columnsOf(row: HitRow): readonly string[] {
    if (row.scope === "item") return row.columns ?? [];
    if (row.scope === "group") return row.header_columns ?? [];
    return (row.seen_in ?? []).flatMap((place) => (place.kind === "column" ? [place.column] : []));
}

function textOf(row: HitRow, place: FilePlace, word: SearchWord): string {
    switch (place) {
        case "name":
            return row.scope === "item" ? row.key.slice(row.key.lastIndexOf("/") + 1) : (row.name ?? "");
        case "path":
            return row.scope === "item" ? row.key : (row.pattern ?? "");
        case "column":
            return columnsOf(row).find((column) => findWord(column, word) !== null) ?? "";
        case "note":
            return row.note;
        default: {
            const exhaustive: never = place;
            return exhaustive;
        }
    }
}

function matchOf(row: HitRow, word: SearchWord, place: FilePlace): WordMatch {
    const text = textOf(row, place, word);
    const span = findWord(text, word);
    if (place !== "note") return { word: word.typed, place, text, start: span?.start ?? 0, length: span?.length ?? 0 };
    // With no position, the first sentence of the note stands for it.
    const sentence = sentenceAround(text, span ?? { start: 0, length: 1 });
    return span === null ? { word: word.typed, place, text: sentence.text, start: 0, length: 0 } : { word: word.typed, place, ...sentence };
}

function whyOf(row: HitRow, words: readonly SearchWord[]): WordMatch[] {
    const { places } = row;
    if (places === null) return [];
    return words.map((word, index) => matchOf(row, word, presentAt(PLACES, presentAt(places, index, "the place of a word") - 1, "the name of a place")));
}

function hitOf(row: HitRow, words: readonly SearchWord[]): FileHit {
    const why = whyOf(row, words);
    return {
        owner: row.owner_kind === "analysis" ? { kind: "analysis", analysisId: row.owner_id } : { kind: "index_root", indexRootId: row.owner_id },
        type: typeOf(row),
        entry: row.key,
        title: row.title,
        why,
        fileTime: row.file_time?.toISOString() ?? null,
        score: row.score,
        origin: { runId: row.run_id, stepId: row.step_id, stepTitle: row.step_title, threadId: row.thread_id },
        ...wordsOf(row),
        format: row.format,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        version: row.version,
        shape: shapeOf(row),
        facts: factsOf(row),
        headerPath: row.scope === "group" && why.some((match) => match.place === "column") ? row.header_path : null,
    };
}

function positionOf(row: HitRow): FileSearchPosition {
    const rank = presentAt(POSITION_RANKS, row.rank, "the rank of a position");
    return { rank, key: row.key, ownerId: row.owner_id, ownerKind: row.owner_kind, scope: row.scope };
}

/** The hits of a search, and the count of the items of its reach. */
export function searchFiles(q: Querier, query: FileSearchQuery): ResultAsync<FileSearch, DbError> {
    const noMatch = query.vector === null && query.words.length === 0;
    if (query.limit <= 0 || noMatch) return okAsync({ hits: [], items: 0, last: null });
    const statement = fileSearchStatement(query);
    return tryQuery("fileSearch.search", async () => {
        const { rows } = await q.query<{ items: number; key: string | null }>({ text: statement.text, values: statement.values });
        // A search with no hit gives one row, which holds only the count.
        const matches = rows.filter((row) => row.key !== null).map((row) => HitRowSchema.parse(row));
        const page = matches.slice(0, query.limit);
        const last = matches.length > page.length ? page.at(-1) : undefined;
        return {
            hits: page.map((row) => hitOf(row, query.words)),
            items: presentFirst(rows, "the count of a search").items,
            last: last === undefined ? null : positionOf(last),
        };
    });
}

/** At most `limit` of the analyses whose record names the project, in the order of the id. */
export function queryProjectAnalysisIds(q: Querier, projectId: string, limit: number): ResultAsync<string[], DbError> {
    return tryQuery("fileSearch.queryProjectAnalysisIds", async () => {
        const { rows } = await q.query<{ analysis_id: string }>({
            text: "SELECT analysis_id FROM cortex_analysis_projects WHERE project_id = $1 ORDER BY analysis_id LIMIT $2",
            values: [projectId, limit],
        });
        return rows.map((row) => row.analysis_id);
    });
}
