/**
 * The search over the items and the notes that a view holds, as one statement.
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
import { HARNESS_PRIVATE_DIR } from "../lib/private-dir.js";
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
 * The owners that a search reads, and no other: the caller decides before the search which ones it can read. `outputs`
 * names the places of the analyses that the view knows.
 */
export type FileSearchReach = {
    readonly analysisIds: readonly string[];
    readonly indexRootIds: readonly string[];
    readonly outputs: readonly OutputPlace[];
};

/** The position of an exact match in the order of the search. */
export type FileSearchPosition = {
    /** 0 for a column match, 1 for a path match. */
    readonly rank: 0 | 1;
    readonly key: string;
    readonly ownerId: string;
    readonly ownerKind: ItemOwner["kind"];
    readonly scope: "item" | "group" | "dimension";
};

/**
 * `vector` is the embedding of the query, and its width selects the notes. With `null` only exact matches come, and only
 * then can `after` give the position that the matches must follow.
 */
export type FileSearchQuery = (
    | { readonly vector: readonly number[] | null; readonly after?: never }
    | { readonly vector: null; readonly after?: FileSearchPosition }
) & {
    readonly reach: FileSearchReach;
    /** The text of the query, for the exact matches. Empty: no exact match. */
    readonly text: string;
    readonly limit: number;
    /** Only hits of these types. Absent: each type. */
    readonly types?: readonly FileHitType[];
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

export type FileSearch = {
    readonly hits: FileHit[];
    /** The count of the items of the reach, for {@link FILE_SEARCH_BOUND}. */
    readonly items: number;
    /** The position of the last hit, for `after`. `null` when no match follows it, and with a vector. */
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

/**
 * The search as one statement: its text and its values.
 *
 * `noted` reads each note of the reach one time and keeps the distance, not the embedding, thus no sort and no hash
 * holds a vector. `exact` takes at most `limit` hits after the position of `after`. With no vector each distance is
 * NULL, thus the position holds no distance, and the statement reads one match past `limit` to show whether a match
 * follows the page. When `exact` takes fewer than its limit, it holds each exact match, thus `semantic` can leave out
 * the hits that it holds. When it takes its limit, no semantic hit comes through. Both parts drop a file of an index
 * root that is the copy of an output of the reach before their limit.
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
        WHERE ${inReach("n")} AND ${visibleSql("n.key")} AND (${sameWidth} OR (${onHeader})))`);

    const types = query.types === undefined ? null : `${param([...query.types])}::text[]`;
    // The row comparison takes the collation of each column, the collation of the `ORDER BY`: "C" for `key`.
    const { after } = query;
    const afterPosition =
        after === undefined
            ? ""
            : `WHERE (rank, key, owner_id, owner_kind, scope) > (${param(after.rank)}::int, ${param(after.key)}::text,
                   ${param(after.ownerId)}::text, ${param(after.ownerKind)}::text, ${param(after.scope)}::text)`;
    withs.push(`exact AS (
        SELECT * FROM (
            SELECT i.owner_id, i.owner_kind, 'item' AS scope, i.path AS key, CASE WHEN ${onColumn} THEN 0 ELSE 1 END AS rank, o.distance
            FROM cortex_items i
            LEFT JOIN noted o ON o.owner_id = i.owner_id AND o.owner_kind = i.owner_kind AND o.scope = 'item' AND o.key = i.path
            WHERE ${text === null ? "false" : inReach("i")} AND (${onColumn} OR ${onPath}) AND ${visibleSql("i.path")}
              AND ${types === null ? "true" : `${itemTypeSql("i")} = ANY(${types})`} AND ${notCovered("i", "i.path")}
            UNION ALL
            SELECT owner_id, owner_kind, scope, key, 0, distance FROM noted
            WHERE on_header AND ${types === null ? "true" : `note_type = ANY(${types})`}
        ) AS matched
        ${afterPosition}
        ORDER BY rank, distance, key, owner_id, owner_kind, scope
        LIMIT ${limit})`);

    const typedJoin =
        types === null ? "" : "LEFT JOIN cortex_items i ON o.scope = 'item' AND i.owner_id = o.owner_id AND i.owner_kind = o.owner_kind AND i.path = o.key";
    withs.push(`semantic AS (
        SELECT o.owner_id, o.owner_kind, o.scope, o.key, 2 AS rank, o.distance
        FROM noted o ${typedJoin}
        WHERE o.distance IS NOT NULL AND ${notCovered("o", "o.key")}
          AND ${types === null ? "true" : `COALESCE(o.note_type, ${itemTypeSql("i")}) = ANY(${types})`}
          AND NOT EXISTS (SELECT FROM exact e WHERE e.owner_id = o.owner_id AND e.owner_kind = o.owner_kind AND e.scope = o.scope AND e.key = o.key)
        ORDER BY o.distance, o.key, o.owner_id, o.owner_kind, o.scope
        LIMIT ${limit})`);
    withs.push(`hits AS (
        SELECT * FROM (SELECT * FROM exact UNION ALL SELECT * FROM semantic) AS both_parts
        ORDER BY rank, distance, key, owner_id, owner_kind, scope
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
        ORDER BY h.rank, h.distance, h.key, h.owner_id, h.owner_kind, h.scope`;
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

function positionOf(row: HitRow): FileSearchPosition {
    return { rank: row.rank === 0 ? 0 : 1, key: row.key, ownerId: row.owner_id, ownerKind: row.owner_kind, scope: row.scope };
}

/** The hits of a search, and the count of the items of its reach. */
export function searchFiles(q: Querier, query: FileSearchQuery): ResultAsync<FileSearch, DbError> {
    if (query.limit <= 0) return okAsync({ hits: [], items: 0, last: null });
    const statement = fileSearchStatement(query);
    return tryQuery("fileSearch.search", async () => {
        const { rows } = await q.query<{ items: number; key: string | null }>({ text: statement.text, values: statement.values });
        // A search with no hit gives one row, which holds only the count.
        const matches = rows.filter((row) => row.key !== null).map((row) => HitRowSchema.parse(row));
        const page = matches.slice(0, query.limit);
        const last = matches.length > page.length ? page.at(-1) : undefined;
        return {
            hits: page.map(hitOf),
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
