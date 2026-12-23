/**
 * The search over the items and the notes that the view of a session reads, as one statement.
 *
 * First come the exact matches: the text equals a column name of an item or of the header of a group note, then the
 * text is a part of the path of an item, with no regard to case. Then comes the cosine rank of the notes that have an
 * embedding of the width of the query. No hit comes twice. A group is one hit.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { DataProfileVariationPlace } from "../contracts/data-profile.js";
import { FILE_KIND_IDS, type FileKind } from "../contracts/file-notes.js";
import { tryQuery, type DbError } from "../lib/db-result.js";
import { presentAt, presentFirst } from "../lib/present.js";
import type { Querier } from "./db.js";
import type { ItemOwner, ItemShape } from "./items.js";

export const FILE_HIT_TYPES = ["output", "output-group", "summary", "synthesis", "project-file", "project-file-group", "dimension"] as const;
export type FileHitType = (typeof FILE_HIT_TYPES)[number];

/** The length of the words that a hit gives. */
export const FILE_HIT_WORDS_CHARS = 400;

/** The most items of a reach within the cost that the spec states. A search past it gives its hits, and the tool logs it. */
export const FILE_SEARCH_BOUND = 50_000;

/** How a hit matched: a column name equals the text, the text is a part of its path, or the cosine rank. */
export type FileHitMatch = "column" | "path" | "semantic";

/** The place of the outputs of an analysis in an index root. `folder` is `""` for the root of the index root. */
export type OutputPlace = { readonly analysisId: string; readonly indexRootId: string; readonly folder: string };

/**
 * The owners that the view of a session reads. An analysis scope reads its own analysis, each analysis of its project,
 * and the index roots of the view. `outputs` names the places of the analyses that the view knows. An index root scope
 * reads its index root only.
 */
export type FileSearchReach =
    | {
          readonly kind: "analysis";
          readonly projectId: string;
          readonly analysisId: string;
          readonly indexRootIds: readonly string[];
          readonly outputs: readonly OutputPlace[];
      }
    | { readonly kind: "index_root"; readonly indexRootId: string };

export type FileSearchQuery = {
    readonly reach: FileSearchReach;
    /** The embedding of the query. Its width selects the notes. `null`: the embedding failed, and only exact matches come. */
    readonly vector: readonly number[] | null;
    /** The text of the query, for the exact matches. Empty: no exact match. */
    readonly text: string;
    readonly limit: number;
    /** Only hits of these types. Absent: each type. */
    readonly types?: readonly FileHitType[];
    /** Analyses that the caller cannot read. They are out before the rank and the limit. */
    readonly excludeAnalysisIds?: readonly string[];
};

export type FileHit = {
    readonly owner: ItemOwner;
    readonly type: FileHitType;
    /** The path of an item, or the key of a group or a dimension. */
    readonly entry: string;
    readonly match: FileHitMatch;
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
    /** For a column match of a group: the file whose header gave the columns. */
    readonly headerPath: string | null;
};

/** The hits of a search, and the count of the items of its reach, for {@link FILE_SEARCH_BOUND}. */
export type FileSearch = { readonly hits: FileHit[]; readonly items: number };

function itemTypeSql(alias: string): string {
    return `CASE ${alias}.origin WHEN 'listed' THEN 'project-file' WHEN 'run' THEN 'synthesis'
                ELSE CASE WHEN ${alias}.role = 'summary' THEN 'summary' ELSE 'output' END END`;
}

/**
 * The search as one statement: its text and its values.
 *
 * `noted` reads each note of the reach one time and keeps the distance, not the embedding, thus no sort and no hash
 * holds a vector. `exact` takes at most `limit` hits. When it takes fewer, it holds each exact match, thus `semantic`
 * can leave out the hits that it holds. When it takes `limit`, no semantic hit comes through. Both parts drop a file of
 * an index root that is the copy of an output of the reach before their limit.
 */
export function fileSearchStatement(query: FileSearchQuery): { readonly text: string; readonly values: unknown[] } {
    const values: unknown[] = [];
    const param = (value: unknown): string => {
        values.push(value);
        return `$${values.length}`;
    };
    const { reach } = query;
    const roots = `${param(reach.kind === "analysis" ? [...reach.indexRootIds] : [reach.indexRootId])}::text[]`;
    const limit = `${param(query.limit)}::int`;

    const withs: string[] = [];
    let analyses: string | null = null;
    if (reach.kind === "analysis") {
        const excluded = query.excludeAnalysisIds ?? [];
        const except = excluded.length > 0 ? `WHERE NOT (a.id = ANY(${param([...excluded])}::text[]))` : "";
        // An array, not `IN (SELECT ...)`: inside the `OR`, a subquery is a filter on each row of the table. The array
        // is computed once, and it is the key of one scan of the key of the items.
        withs.push(`reach AS MATERIALIZED (
            SELECT ARRAY(SELECT a.id FROM (
                             SELECT p.analysis_id AS id FROM cortex_analysis_projects p WHERE p.project_id = ${param(reach.projectId)}
                             UNION SELECT ${param(reach.analysisId)}::text) AS a ${except}) AS analyses)`);
        analyses = "(SELECT analyses FROM reach)::text[]";
    }
    const inReach = (alias: string): string => {
        const ofRoots = `(${alias}.owner_kind = 'index_root' AND ${alias}.owner_id = ANY(${roots}))`;
        return analyses === null ? ofRoots : `((${alias}.owner_kind = 'analysis' AND ${alias}.owner_id = ANY(${analyses})) OR ${ofRoots})`;
    };

    const outputs = reach.kind === "analysis" ? reach.outputs : [];
    if (analyses !== null && outputs.length > 0) {
        withs.push(`covered AS (
            SELECT p.index_root_id AS owner_id, CASE WHEN p.folder = '' THEN a.path ELSE p.folder || '/' || a.path END AS path
            FROM unnest(${param(outputs.map((place) => place.analysisId))}::text[],
                        ${param(outputs.map((place) => place.indexRootId))}::text[],
                        ${param(outputs.map((place) => place.folder))}::text[]) AS p(analysis_id, index_root_id, folder)
            JOIN cortex_items a ON a.owner_id = p.analysis_id AND a.owner_kind = 'analysis'
            WHERE p.analysis_id = ANY(${analyses}))`);
    }
    const notCovered = (alias: string, path: string): string =>
        outputs.length === 0 ? "true" : `NOT (${alias}.owner_kind = 'index_root' AND (${alias}.owner_id, ${path}) IN (SELECT owner_id, path FROM covered))`;

    const text = query.text.length > 0 ? `${param(query.text)}::text` : null;
    const hasColumn = (columns: string): string =>
        text === null ? "false" : `EXISTS (SELECT FROM unnest(${columns}) AS c(name) WHERE lower(c.name) = lower(${text}))`;
    const onColumn = hasColumn("i.columns");
    const onPath = text === null ? "false" : `strpos(lower(i.path COLLATE "default"), lower(${text})) > 0`;

    const vector = query.vector === null || query.vector.length === 0 ? null : `${param(`[${query.vector.join(",")}]`)}::vector`;
    const sameWidth = vector === null ? "false" : `vector_dims(n.embedding) = vector_dims(${vector})`;
    const distance = vector === null ? "NULL::float8" : `CASE WHEN ${sameWidth} THEN n.embedding <=> ${vector} END`;
    const onHeader = `n.target = 'group' AND ${hasColumn("n.header_columns")}`;
    withs.push(`noted AS MATERIALIZED (
        SELECT n.owner_id, n.owner_kind, n.scope, n.key,
               CASE n.target WHEN 'group' THEN CASE WHEN n.run_id IS NULL THEN 'project-file-group' ELSE 'output-group' END
                             WHEN 'dimension' THEN 'dimension' END AS note_type,
               ${onHeader} AS on_header, ${distance} AS distance
        FROM cortex_file_notes n
        WHERE ${inReach("n")} AND (${sameWidth} OR (${onHeader})))`);

    const types = query.types === undefined ? null : `${param([...query.types])}::text[]`;
    withs.push(`exact AS (
        SELECT * FROM (
            SELECT i.owner_id, i.owner_kind, 'item' AS scope, i.path AS key, CASE WHEN ${onColumn} THEN 0 ELSE 1 END AS rank, o.distance
            FROM cortex_items i
            LEFT JOIN noted o ON o.owner_id = i.owner_id AND o.owner_kind = i.owner_kind AND o.scope = 'item' AND o.key = i.path
            WHERE ${text === null ? "false" : inReach("i")} AND (${onColumn} OR ${onPath})
              AND ${types === null ? "true" : `${itemTypeSql("i")} = ANY(${types})`} AND ${notCovered("i", "i.path")}
            UNION ALL
            SELECT owner_id, owner_kind, scope, key, 0, distance FROM noted
            WHERE on_header AND ${types === null ? "true" : `note_type = ANY(${types})`}
        ) AS matched
        ORDER BY rank, distance, key, owner_id
        LIMIT ${limit})`);

    const typedJoin =
        types === null ? "" : "LEFT JOIN cortex_items i ON o.scope = 'item' AND i.owner_id = o.owner_id AND i.owner_kind = o.owner_kind AND i.path = o.key";
    withs.push(`semantic AS (
        SELECT o.owner_id, o.owner_kind, o.scope, o.key, 2 AS rank, o.distance
        FROM noted o ${typedJoin}
        WHERE o.distance IS NOT NULL AND ${notCovered("o", "o.key")}
          AND ${types === null ? "true" : `COALESCE(o.note_type, ${itemTypeSql("i")}) = ANY(${types})`}
          AND NOT EXISTS (SELECT FROM exact e WHERE e.owner_id = o.owner_id AND e.owner_kind = o.owner_kind AND e.scope = o.scope AND e.key = o.key)
        ORDER BY o.distance, o.key, o.owner_id
        LIMIT ${limit})`);
    withs.push(`hits AS (
        SELECT * FROM (SELECT * FROM exact UNION ALL SELECT * FROM semantic) AS both_parts
        ORDER BY rank, distance, key, owner_id
        LIMIT ${limit})`);

    const words = (alias: string): string => `left(concat_ws(' Watch out: ', ${alias}.words, ${alias}.watch_out), ${FILE_HIT_WORDS_CHARS})`;
    const statement = `WITH ${withs.join(",\n")}
        SELECT c.items, h.owner_id, h.owner_kind, h.scope, h.key, h.rank, 1 - h.distance AS score,
               i.origin, i.role, i.shape, i.members, i.format, i.size_bytes::text AS size_bytes, i.version, i.thread_id,
               COALESCE(i.run_id, n.run_id) AS run_id, COALESCE(i.step_id, n.step_id) AS step_id,
               COALESCE(i.step_title, n.step_title) AS step_title,
               n.target, n.kind, n.name, n.pattern, n.files, n.seen_in, n.header_path, ${words("n")} AS words,
               g.kind AS group_kind, ${words("g")} AS group_words
        FROM (SELECT count(*)::int AS items FROM cortex_items i WHERE ${inReach("i")}) AS c
        LEFT JOIN hits h ON true
        LEFT JOIN cortex_items i ON h.scope = 'item' AND i.owner_id = h.owner_id AND i.owner_kind = h.owner_kind AND i.path = h.key
        LEFT JOIN cortex_file_notes n ON n.owner_id = h.owner_id AND n.owner_kind = h.owner_kind AND n.scope = h.scope AND n.key = h.key
        LEFT JOIN cortex_file_notes g ON g.owner_id = i.owner_id AND g.owner_kind = i.owner_kind AND g.scope = 'group' AND g.key = i.group_key
        ORDER BY h.rank, h.distance, h.key, h.owner_id`;
    return { text: statement, values };
}

const MATCHES: readonly FileHitMatch[] = ["column", "path", "semantic"];

const HitRowSchema = z.object({
    owner_id: z.string(),
    owner_kind: z.enum(["analysis", "index_root"]),
    scope: z.enum(["item", "group", "dimension"]),
    key: z.string(),
    rank: z.number().int().min(0).max(2),
    score: z.number().nullable(),
    origin: z.enum(["listed", "step", "run", "thread", "analysis"]).nullable(),
    role: z.enum(["output", "summary", "synthesis"]).nullable(),
    shape: z.enum(["file", "zarr", "10x", "indexed", "dicom"]).nullable(),
    members: z.number().int().nullable(),
    format: z.string().nullable(),
    size_bytes: z.string().nullable(),
    version: z.string().nullable(),
    thread_id: z.string().nullable(),
    run_id: z.string().nullable(),
    step_id: z.string().nullable(),
    step_title: z.string().nullable(),
    target: z.enum(["item", "text", "group", "dimension"]).nullable(),
    kind: z.enum(FILE_KIND_IDS).nullable(),
    name: z.string().nullable(),
    pattern: z.string().nullable(),
    files: z.number().int().nullable(),
    // Only the harness writes the column, from the places of a variation, thus the shape of each member holds.
    seen_in: z.custom<readonly DataProfileVariationPlace[]>(Array.isArray).nullable(),
    header_path: z.string().nullable(),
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

function hitOf(row: HitRow): FileHit {
    const match = presentAt(MATCHES, row.rank, "the match kind of a rank");
    return {
        owner: row.owner_kind === "analysis" ? { kind: "analysis", analysisId: row.owner_id } : { kind: "index_root", indexRootId: row.owner_id },
        type: typeOf(row),
        entry: row.key,
        match,
        score: row.score,
        origin: { runId: row.run_id, stepId: row.step_id, stepTitle: row.step_title, threadId: row.thread_id },
        ...wordsOf(row),
        format: row.format,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        version: row.version,
        shape: shapeOf(row),
        facts: factsOf(row),
        headerPath: match === "column" && row.scope === "group" ? row.header_path : null,
    };
}

/**
 * The hits of a search, and the count of the items of its reach. The analysis of the reach comes with no regard to its
 * project, and another analysis only when its record names the project of the reach.
 */
export function searchFiles(q: Querier, query: FileSearchQuery): ResultAsync<FileSearch, DbError> {
    if (query.limit <= 0) return okAsync({ hits: [], items: 0 });
    const statement = fileSearchStatement(query);
    return tryQuery("fileSearch.search", async () => {
        const { rows } = await q.query<{ items: number; key: string | null }>({ text: statement.text, values: statement.values });
        // A search with no hit gives one row, which holds only the count.
        const hits = rows.filter((row) => row.key !== null).map((row) => hitOf(HitRowSchema.parse(row)));
        return { hits, items: presentFirst(rows, "the count of a search").items };
    });
}
