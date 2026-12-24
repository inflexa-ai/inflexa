/**
 * The search over the items and the notes that a view holds, as one statement.
 *
 * First come the matches by words: each word of the query is in the name, the path, a column name, or the own note of an
 * item, a group, or a dimension. The whole text in the name comes first, then the weakest of the best places of the words
 * gives the order. Then comes the cosine rank of the notes that have an embedding of the width of the query and are
 * not weak for it. No hit comes twice. A group is one hit.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { DataProfileVariationPlace } from "../contracts/data-profile.js";
import { FILE_KIND_IDS, type FileKind } from "../contracts/file-notes.js";
import { tryQuery, type DbError } from "../lib/db-result.js";
import { presentAt, presentFirst } from "../lib/present.js";
import { HARNESS_PRIVATE_DIR } from "../lib/private-dir.js";
import type { Querier } from "./db.js";
import type { ItemOwner, ItemShape } from "./items.js";
import { findWord, sentenceAround, type SearchWord } from "./search-words.js";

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
 * names the places of the analyses that the view knows.
 */
export type FileSearchReach = {
    readonly analysisIds: readonly string[];
    readonly indexRootIds: readonly string[];
    readonly outputs: readonly OutputPlace[];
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
    readonly shape: ItemShape | null;
    readonly facts:
        | { readonly kind: "group"; readonly name: string; readonly pattern: string; readonly files: number }
        | { readonly kind: "dimension"; readonly name: string; readonly seenIn: readonly DataProfileVariationPlace[] }
        | null;
    /** For a group with a word in a column: the file whose header gave the columns. */
    readonly headerPath: string | null;
};

export type FileSearch = {
    readonly hits: FileHit[];
    /** The count of the items of the reach, for {@link FILE_SEARCH_BOUND}. */
    readonly items: number;
    /** The position of the last hit, for `after`: only with the `vector` `null`, and only when a match follows that hit. */
    readonly last: FileSearchPosition | null;
};

function itemTypeSql(alias: string): string {
    return `CASE ${alias}.origin WHEN 'listed' THEN 'project-file' WHEN 'run' THEN 'synthesis'
                ELSE CASE WHEN ${alias}.role = 'summary' THEN 'summary' ELSE 'output' END END`;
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
 * The matches by words come from each item, group note, and dimension note of the reach, and `worded` takes at most
 * `limit` of them. With no vector it takes them after the position of `after`. Each distance is then NULL, thus the
 * position holds no distance, and the statement reads one match past `limit` to show whether a match follows the page.
 * Both parts drop a file of an index root that is the copy of an output of the reach before their limit.
 *
 * With a vector, `matched` keeps each match by words, thus `semantic` gives none of them, also none past the limit of
 * `worded`. `worded` leaves half of the limit, without the fraction, to `semantic`, or fewer places when `semantic` has
 * fewer rows. `semantic` drops the weak notes before its limit, thus the matches by words take their places. `noted`
 * reads each note of the reach one time and keeps the distance, not the embedding, thus no sort and no hash holds a
 * vector.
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

    const withs: string[] = [];
    // A value, not a subquery: inside the `OR`, the array is the key of one scan of the key of the items.
    const analyses = `${param([...reach.analysisIds])}::text[]`;
    const inReach = (alias: string): string =>
        `((${alias}.owner_kind = 'analysis' AND ${alias}.owner_id = ANY(${analyses})) OR (${alias}.owner_kind = 'index_root' AND ${alias}.owner_id = ANY(${roots})))`;

    const rootIds = new Set(reach.indexRootIds);
    const outputs = reach.outputs.filter((place) => rootIds.has(place.indexRootId));
    if (outputs.length > 0) {
        withs.push(`covered AS (
            SELECT p.index_root_id AS owner_id, CASE WHEN p.folder = '' THEN a.path ELSE p.folder || '/' || a.path END AS path
            FROM unnest(${param(outputs.map((place) => place.analysisId))}::text[],
                        ${param(outputs.map((place) => place.indexRootId))}::text[],
                        ${param(outputs.map((place) => place.folder))}::text[]) AS p(analysis_id, index_root_id, folder)
            JOIN cortex_items a ON a.owner_id = p.analysis_id AND a.owner_kind = 'analysis'
            WHERE p.analysis_id = ANY(${analyses}))`);
    }
    // `NOT EXISTS`, not `NOT IN`: only it becomes an anti-join. A `NOT IN` list that does not fit in the hash memory is
    // read through for each file.
    const notCovered = (alias: string, path: string): string =>
        outputs.length === 0
            ? "true"
            : `NOT EXISTS (SELECT FROM covered c WHERE ${alias}.owner_kind = 'index_root' AND c.owner_id = ${alias}.owner_id AND c.path = ${path})`;

    const types = query.types === undefined ? null : `${param([...query.types])}::text[]`;
    const noteType = `CASE n.target WHEN 'group' THEN CASE WHEN n.run_id IS NULL THEN 'project-file-group' ELSE 'output-group' END
                                    WHEN 'dimension' THEN 'dimension' END`;
    const noteText = (alias: string): string => `concat_ws(chr(10), ${alias}.words, ${alias}.watch_out)`;

    const vector = query.vector === null ? null : `${param(`[${query.vector.join(",")}]`)}::vector`;
    if (vector !== null) {
        // The width is in a `CASE` and not in the `WHERE`: the planner estimates an equality of two `vector_dims` at 0.5%
        // of the rows, and then it joins `noted` in a nested loop. The `CASE` compares no two vectors of different widths.
        withs.push(`noted AS MATERIALIZED (
            SELECT * FROM (
                SELECT n.owner_id, n.owner_kind, n.scope, n.key, ${noteType} AS note_type,
                       CASE WHEN vector_dims(n.embedding) = vector_dims(${vector}) THEN n.embedding <=> ${vector} END AS distance
                FROM cortex_file_notes n
                WHERE ${inReach("n")} AND ${visibleSql("n.key")}
                OFFSET 0
            ) AS d
            WHERE d.distance IS NOT NULL)`);
    }

    const words = query.words.map(({ longest, needle }) => ({ longest: `${param(longest)}::text`, needle: `${param(needle)}::text` }));
    type Word = (typeof words)[number];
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

    const notedJoin =
        vector === null ? "" : "LEFT JOIN noted o ON o.owner_id = p.owner_id AND o.owner_kind = p.owner_kind AND o.scope = p.scope AND o.key = p.key";
    // The row comparison takes the collation of each column, the collation of the `ORDER BY`: "C" for `key`.
    const { after } = query;
    const afterPosition =
        after === undefined
            ? ""
            : `WHERE (rank, key, owner_id, owner_kind, scope) > (${param(after.rank)}::int, ${param(after.key)}::text,
                   ${param(after.ownerId)}::text, ${param(after.ownerKind)}::text, ${param(after.scope)}::text)`;
    // Each `OFFSET 0` keeps a level apart, thus a lower text, a name, and a place are computed one time for each row.
    // `num_nulls`, not `array_position(..) IS NULL`: the planner estimates the `IS NULL` at 0.5% of the rows and the `<`
    // at one third. At 0.5%, many words leave so few expected matches that it joins `noted` in a nested loop.
    const matches = `
            SELECT p.owner_id, p.owner_kind, p.scope, p.key,
                   CASE WHEN strpos(${splitSql("p.name")}, ${phrase}) > 0 THEN 0 ELSE GREATEST(${weakest}) END AS rank,
                   ${vector === null ? "NULL::float8" : "o.distance"} AS distance, p.places
            FROM (
                SELECT f.owner_id, f.owner_kind, f.scope, f.key, f.name, ARRAY[${words.map(placeOf).join(", ")}]::int[] AS places
                FROM (
                    SELECT l.owner_id, l.owner_kind, l.scope, l.key, l.path, l.columns, l.note, l.path_lower, l.columns_lower, l.note_lower,
                           ${itemName} AS name, ${lowerSql(itemName)} AS name_lower
                    FROM (
                        SELECT t.owner_id, t.owner_kind, t.scope, t.key, t.name, t.path, t.columns, t.note,
                               ${lowerSql("t.name")} AS name_lower, ${lowerSql("t.path")} AS path_lower,
                               ${lowerSql("array_to_string(t.columns, chr(10))")} AS columns_lower, ${lowerSql("t.note")} AS note_lower
                        FROM (
                            SELECT i.owner_id, i.owner_kind, 'item' AS scope, i.path AS key, NULL::text AS name, i.path, i.columns,
                                   ${noteText("n")} AS note
                            FROM cortex_items i
                            LEFT JOIN cortex_file_notes n ON n.owner_id = i.owner_id AND n.owner_kind = i.owner_kind AND n.scope = 'item' AND n.key = i.path
                            WHERE ${inReach("i")} AND ${visibleSql("i.path")} AND ${notCovered("i", "i.path")}
                              AND ${types === null ? "true" : `${itemTypeSql("i")} = ANY(${types})`}
                            UNION ALL
                            SELECT n.owner_id, n.owner_kind, n.scope, n.key, n.name, n.pattern,
                                   CASE n.target WHEN 'group' THEN n.header_columns
                                        ELSE ARRAY(SELECT s.place ->> 'column' FROM jsonb_array_elements(n.seen_in) WITH ORDINALITY AS s(place, at) ORDER BY s.at) END,
                                   ${noteText("n")}
                            FROM cortex_file_notes n
                            WHERE ${inReach("n")} AND n.scope <> 'item' AND ${visibleSql("n.key")}
                              AND ${types === null ? "true" : `${noteType} = ANY(${types})`}
                        ) AS t
                        OFFSET 0
                    ) AS l
                    WHERE ${somewhere}
                    OFFSET 0
                ) AS f
                OFFSET 0
            ) AS p
            ${notedJoin}
            WHERE num_nulls(VARIADIC p.places) < 1`;
    const order = "ORDER BY rank, distance, key, owner_id, owner_kind, scope";

    if (query.vector === null) {
        withs.push(`worded AS (
        SELECT * FROM (${matches}
        ) AS matched
        ${afterPosition}
        ${order}
        LIMIT ${limit})`);
    } else {
        const typedJoin =
            types === null ? "" : "LEFT JOIN cortex_items i ON o.scope = 'item' AND i.owner_id = o.owner_id AND i.owner_kind = o.owner_kind AND i.path = o.key";
        // The bound is on the distance, not on `1 - distance`: that second subtraction rounds, and it can drop a note exactly
        // at the value. The `NaN` distance of a zero vector is above each bound.
        const near = query.minSimilarity === null ? "true" : `o.distance <= 1 - ${param(query.minSimilarity)}::float8`;
        const semanticLimit = query.minSimilarity === null ? `LEAST(${limit}, ${UNMEASURED_SEMANTIC_HITS})` : limit;
        withs.push(`matched AS MATERIALIZED (${matches})`);
        withs.push(`semantic AS (
            SELECT o.owner_id, o.owner_kind, o.scope, o.key, ${SEMANTIC_RANK} AS rank, o.distance, NULL::int[] AS places
            FROM noted o ${typedJoin}
            WHERE ${notCovered("o", "o.key")}
              AND ${near}
              AND ${types === null ? "true" : `COALESCE(o.note_type, ${itemTypeSql("i")}) = ANY(${types})`}
              AND NOT EXISTS (SELECT FROM matched e WHERE e.owner_id = o.owner_id AND e.owner_kind = o.owner_kind AND e.scope = o.scope AND e.key = o.key)
            ${order}
            LIMIT ${semanticLimit})`);
        withs.push(`worded AS (
            SELECT * FROM matched
            ${order}
            LIMIT ${limit} - (SELECT LEAST(count(*), ${limit} / 2) FROM semantic))`);
    }
    withs.push(`hits AS (
        SELECT * FROM (SELECT * FROM worded${vector === null ? "" : " UNION ALL SELECT * FROM semantic"}) AS both_parts
        ${order}
        LIMIT ${limit})`);

    const cut = (alias: string): string => `left(concat_ws(' Watch out: ', ${alias}.words, ${alias}.watch_out), ${FILE_HIT_WORDS_CHARS})`;
    const statement = `WITH ${withs.join(",\n")}
        SELECT c.items, h.owner_id, h.owner_kind, h.scope, h.key, h.rank, h.places, 1 - h.distance AS score,
               i.origin, i.role, i.shape, i.members, i.format, i.size_bytes::text AS size_bytes, i.version, i.thread_id, i.columns,
               CASE WHEN i.origin = 'listed' THEN i.modified_at ELSE i.created_at END AS file_time,
               COALESCE(i.run_id, n.run_id) AS run_id, COALESCE(i.step_id, n.step_id) AS step_id,
               COALESCE(i.step_title, n.step_title) AS step_title,
               n.target, n.kind, n.title, n.name, n.pattern, n.files, n.seen_in, n.header_path, n.header_columns,
               ${noteText("n")} AS note, ${cut("n")} AS words, g.kind AS group_kind, ${cut("g")} AS group_words
        FROM (SELECT count(*)::int AS items FROM cortex_items i WHERE ${inReach("i")}) AS c
        LEFT JOIN hits h ON true
        LEFT JOIN cortex_items i ON h.scope = 'item' AND i.owner_id = h.owner_id AND i.owner_kind = h.owner_kind AND i.path = h.key
        LEFT JOIN cortex_file_notes n ON n.owner_id = h.owner_id AND n.owner_kind = h.owner_kind AND n.scope = h.scope AND n.key = h.key
        LEFT JOIN cortex_file_notes g ON g.owner_id = i.owner_id AND g.owner_kind = i.owner_kind AND g.scope = 'group' AND g.key = i.group_key
        ORDER BY h.rank, h.distance, h.key, h.owner_id, h.owner_kind, h.scope`;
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
    target: z.enum(["item", "text", "group", "dimension"]).nullable(),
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

function shapeOf(row: HitRow): ItemShape | null {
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
    if (row.words !== "") return { words: row.words, descriptionOf: row.scope === "group" ? "group" : "item", kind: row.kind };
    if (row.group_words !== "") return { words: row.group_words, descriptionOf: "group", kind: row.group_kind };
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
