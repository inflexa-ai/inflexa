/**
 * The file index of the projects: the rows of `cortex_file_index`, and the per-analysis `search_<analysisId>` tables of
 * an earlier release that a move reads and drops. Each statement that names the index lives in this module, thus a
 * change of the storage form changes this module only.
 *
 * A row has one owner: an analysis, under the project of the scope that wrote it, or a source, under no project. Its
 * natural key is the owner, the type, and the entry. Each accessor takes the querier of the caller, except the replace
 * of the profile rows of an owner, which opens its own transaction.
 *
 * Each write that takes a set of rows sends one statement for each page of at most {@link FILE_INDEX_PAGE_ROWS} rows,
 * thus no statement grows with the count of the rows. A write skips each row whose entry breaks the check of the
 * entry ({@link isStagedPath}) before its statement, thus one file with an unusual name costs only its own row. The
 * search is one statement.
 */

import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import { presentAt } from "../lib/present.js";
import { UnknownRecordSchema } from "../lib/unknown-containers.js";
import type { ReadableSet } from "../workspace/project-view.js";
import { searchIndexName } from "../workspace/search-config.js";
import type { Querier } from "./db.js";
import { isSqlIdentifier } from "./vector-store.js";

export const FILE_INDEX_TYPES = ["output", "summary", "synthesis", "input", "input-group", "input-dimension", "input-kind"] as const;
export type FileIndexType = (typeof FILE_INDEX_TYPES)[number];

/** The types that a profile writes. A replace of the profile of an owner deletes exactly these types of that owner. */
export const FILE_INDEX_PROFILE_TYPES = ["input-group", "input-dimension", "input", "input-kind"] as const satisfies readonly FileIndexType[];
export type FileIndexProfileType = (typeof FILE_INDEX_PROFILE_TYPES)[number];

export const FILE_INDEX_TIERS = ["headline", "supporting", "raw"] as const;
export type FileIndexTier = (typeof FILE_INDEX_TIERS)[number];

export const FILE_INDEX_OWNER_KINDS = ["run", "thread", "analysis"] as const;
export type FileIndexOwnerKind = (typeof FILE_INDEX_OWNER_KINDS)[number];

export const FILE_INDEX_PAGE_ROWS = 500;

/** The length of the description that a hit gives. */
export const FILE_INDEX_HIT_DESCRIPTION_CHARS = 400;

export const OLD_SEARCH_PAGE_ROWS = 500;

export type FileIndexOwner =
    | { readonly kind: "analysis"; readonly analysisId: string; readonly projectId: string }
    | { readonly kind: "source"; readonly sourceId: string };

/** One row as a writer gives it. The owner comes from the call, thus one call writes the rows of one owner. */
export type FileIndexRow = {
    readonly type: FileIndexType;
    /** The path relative to the root of the owner for a file, or the key of a pattern. */
    readonly entry: string;
    /** The owner of a file of an analysis, the same as in `cortex_artifacts`. A row of a source has none. */
    readonly ownerKind?: FileIndexOwnerKind;
    readonly runId?: string;
    readonly stepId?: string;
    readonly stepTitle?: string;
    readonly bundle?: string;
    readonly bundleTitle?: string;
    readonly tier?: FileIndexTier;
    readonly description?: string;
    readonly dataType?: string;
    readonly format?: string;
    readonly sizeBytes?: number;
    /** The column names of a table, from its header. */
    readonly columns?: readonly string[];
    /** The facts of a pattern row: the count, the display pattern, the slots. */
    readonly details?: Readonly<Record<string, unknown>>;
    readonly embedding: readonly number[];
};

export type FileIndexProfileRow = FileIndexRow & { readonly type: FileIndexProfileType };

/**
 * The rows that the view of a session reads. An analysis scope reads its own rows, the rows of each other analysis of
 * its project that the readable set holds, and the rows of the sources of the view. A source scope reads the rows of
 * its source only.
 */
export type FileIndexReach =
    | {
          readonly kind: "analysis";
          readonly projectId: string;
          readonly analysisId: string;
          readonly readable: ReadableSet;
          /** The sources of the view: empty when the view has no project part. */
          readonly sourceIds: readonly string[];
      }
    | { readonly kind: "source"; readonly sourceId: string };

export type FileIndexQuery = {
    readonly reach: FileIndexReach;
    /** The embedding of the query. Its width selects the rows: a row of another width is out. */
    readonly vector: readonly number[];
    /** The text of the query, for the exact match on the entry and on the column names. Empty: no exact match. */
    readonly text: string;
    readonly limit: number;
    /** Raw rows are out unless the call asks for them. */
    readonly includeRaw?: boolean;
    /** Only rows of these types. Absent: each type. */
    readonly types?: readonly FileIndexType[];
};

/** How a hit matched: the query equals one of its column names, the query is a part of its entry, or the cosine rank. */
export type FileIndexMatch = "column" | "path" | "semantic";

export type FileIndexHitOwner = { readonly kind: "analysis"; readonly analysisId: string } | { readonly kind: "source"; readonly sourceId: string };

/** The facts of a row that a hit shows. It never holds the embedding or the column names. */
export type FileIndexHit = {
    readonly owner: FileIndexHitOwner;
    readonly type: FileIndexType;
    readonly entry: string;
    readonly match: FileIndexMatch;
    /** The cosine similarity of the row and the query. */
    readonly score: number;
    readonly ownerKind: FileIndexOwnerKind | null;
    readonly runId: string | null;
    readonly stepId: string | null;
    readonly stepTitle: string | null;
    readonly bundle: string | null;
    readonly bundleTitle: string | null;
    readonly tier: FileIndexTier | null;
    /** At most {@link FILE_INDEX_HIT_DESCRIPTION_CHARS} characters. */
    readonly description: string;
    readonly dataType: string | null;
    readonly format: string | null;
    readonly sizeBytes: number | null;
    readonly details: Readonly<Record<string, unknown>> | null;
};

/** One row of an old per-analysis table. `metadata.text` holds its embedded text. */
export type OldSearchRow = { readonly id: number; readonly vectorId: string; readonly metadata: Readonly<Record<string, unknown>> };

/** A page of an old table, and the cursor of the next page: `null` after the last page. */
export type OldSearchPage = { readonly rows: readonly OldSearchRow[]; readonly next: number | null };

/** The most bytes of an entry: the bound of the check, below the limit of a B-tree entry of the unique key. */
const ENTRY_MAX_BYTES = 1024;

// oxlint-disable-next-line no-control-regex, eslint-js/no-restricted-syntax -- matching control characters is the intent: the class is the class of the check, with NUL and a lone surrogate added, and no builtin tests a set of code points.
const REFUSED_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff\\\p{Cs}]/u;

/**
 * Whether a path obeys the rule of a staged path, the check `cortex_file_index_entry_check` and the check
 * `cortex_source_files_path_check`: at most 1024 bytes of UTF-8, no empty, `.`, or `..` segment (thus no leading and no
 * trailing slash), and no control character, line or paragraph separator, bidi format character, byte order mark, or
 * backslash. The predicate also refuses NUL and a lone surrogate, because a text value cannot hold them and the
 * statement fails before a check runs.
 */
export function isStagedPath(path: string): boolean {
    return (
        Buffer.byteLength(path, "utf8") <= ENTRY_MAX_BYTES &&
        path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..") &&
        !REFUSED_CHARACTERS.test(path)
    );
}

function pagesOf<T>(items: readonly T[]): T[][] {
    const pages: T[][] = [];
    for (let start = 0; start < items.length; start += FILE_INDEX_PAGE_ROWS) pages.push(items.slice(start, start + FILE_INDEX_PAGE_ROWS));
    return pages;
}

/** The last row of each natural key, because one statement can change a row only once. */
function latestByKey<T extends FileIndexRow>(rows: readonly T[]): T[] {
    return [...new Map(rows.map((row) => [`${row.type}\u0000${row.entry}`, row] as const)).values()];
}

function rowRecord(row: FileIndexRow): Record<string, unknown> {
    return {
        type: row.type,
        entry: row.entry,
        owner_kind: row.ownerKind ?? null,
        run_id: row.runId ?? null,
        step_id: row.stepId ?? null,
        step_title: row.stepTitle ?? null,
        bundle: row.bundle ?? null,
        bundle_title: row.bundleTitle ?? null,
        tier: row.tier ?? null,
        description: row.description ?? "",
        data_type: row.dataType ?? null,
        format: row.format ?? null,
        size_bytes: row.sizeBytes ?? null,
        columns: row.columns ?? null,
        details: row.details ?? null,
        embedding: row.embedding,
    };
}

const ROW_FIELDS = [
    "type",
    "entry",
    "owner_kind",
    "run_id",
    "step_id",
    "step_title",
    "bundle",
    "bundle_title",
    "tier",
    "description",
    "data_type",
    "format",
    "size_bytes",
    "columns",
    "details",
] as const;

const RECORDSET = `json_to_recordset($4::json) AS r(type text, entry text, owner_kind text, run_id text, step_id text, step_title text,
    bundle text, bundle_title text, tier text, description text, data_type text, format text, size_bytes bigint, columns text[],
    details jsonb, embedding real[])`;

function insertText(conflictTarget: string, onConflict: string): string {
    return `INSERT INTO cortex_file_index (project_id, analysis_id, source_id, ${ROW_FIELDS.join(", ")}, embedding)
            SELECT $1, $2, $3, ${ROW_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector
            FROM ${RECORDSET}
            ON CONFLICT ${conflictTarget} ${onConflict}`;
}

const UPDATE_EACH_FIELD = `DO UPDATE SET
              project_id = EXCLUDED.project_id, ${ROW_FIELDS.map((field) => `${field} = EXCLUDED.${field}`).join(", ")},
              embedding = EXCLUDED.embedding, updated_at = now()`;

const ANALYSIS_KEY = "(analysis_id, type, entry) WHERE analysis_id IS NOT NULL";
const SOURCE_KEY = "(source_id, type, entry) WHERE source_id IS NOT NULL";
const UPSERT_ANALYSIS_ROWS = insertText(ANALYSIS_KEY, UPDATE_EACH_FIELD);
const UPSERT_ANALYSIS_ROWS_KEEPING_RUN_ROWS = insertText(ANALYSIS_KEY, `${UPDATE_EACH_FIELD} WHERE cortex_file_index.owner_kind IS DISTINCT FROM 'run'`);
const INSERT_ABSENT_ANALYSIS_ROWS = insertText(ANALYSIS_KEY, "DO NOTHING");
const UPSERT_SOURCE_ROWS = insertText(SOURCE_KEY, UPDATE_EACH_FIELD);
const INSERT_ABSENT_SOURCE_ROWS = insertText(SOURCE_KEY, "DO NOTHING");

/** How a write treats a row that its key already has. */
export type FileIndexUpsertOptions = {
    /** Leave a row of a run as it is, the same as the artifact ledger does for a session write of a file of a run. */
    readonly keepRunRows?: boolean;
    /** Leave each row that its key already has, of a run or not: the write adds only the rows whose key is absent. */
    readonly keepExistingRows?: boolean;
};

/** What a write of rows did: the rows that it wrote, and the rows that it skipped because their entry breaks the check. */
export type FileIndexWritten = { readonly written: number; readonly refused: number };

function ownerValues(owner: FileIndexOwner): [string | null, string | null, string | null] {
    return owner.kind === "analysis" ? [owner.projectId, owner.analysisId, null] : [null, null, owner.sourceId];
}

function upsertStatement(owner: FileIndexOwner, options: FileIndexUpsertOptions): string {
    if (owner.kind === "source") return options.keepExistingRows === true ? INSERT_ABSENT_SOURCE_ROWS : UPSERT_SOURCE_ROWS;
    if (options.keepExistingRows === true) return INSERT_ABSENT_ANALYSIS_ROWS;
    return options.keepRunRows === true ? UPSERT_ANALYSIS_ROWS_KEEPING_RUN_ROWS : UPSERT_ANALYSIS_ROWS;
}

function upsertPage(querier: Querier, owner: FileIndexOwner, page: readonly FileIndexRow[], options: FileIndexUpsertOptions): ResultAsync<number, DbError> {
    return tryMutation("fileIndex.upsert", async () => {
        const { rowCount } = await querier.query({
            text: upsertStatement(owner, options),
            values: [...ownerValues(owner), JSON.stringify(page.map(rowRecord))],
        });
        return rowCount ?? 0;
    });
}

/**
 * Write the rows of one owner on their natural key, one page after the other, and stop at the first error: a row whose
 * key has a row gets the new values and the project of the owner, unless the options keep that row. A key that the
 * call names twice keeps its last row. A row whose entry is not a staged path ({@link isStagedPath}) is skipped before
 * the statement and counted. Gives the count of the rows written and the count of the rows skipped.
 */
export function upsertFileIndexRows(
    querier: Querier,
    owner: FileIndexOwner,
    rows: readonly FileIndexRow[],
    options: FileIndexUpsertOptions = {},
): ResultAsync<FileIndexWritten, DbError> {
    const accepted = rows.filter((row) => isStagedPath(row.entry));
    return pagesOf(latestByKey(accepted))
        .reduce<ResultAsync<number, DbError>>(
            (done, page) => done.andThen((count) => upsertPage(querier, owner, page, options).map((more) => count + more)),
            okAsync(0),
        )
        .map((written) => ({ written, refused: rows.length - accepted.length }));
}

function ownerColumn(owner: FileIndexOwner): "analysis_id" | "source_id" {
    return owner.kind === "analysis" ? "analysis_id" : "source_id";
}

function ownerId(owner: FileIndexOwner): string {
    return owner.kind === "analysis" ? owner.analysisId : owner.sourceId;
}

async function replaceProfileIn(
    client: Querier,
    owner: FileIndexOwner,
    pages: Iterable<readonly FileIndexProfileRow[]> | AsyncIterable<readonly FileIndexProfileRow[]>,
): Promise<Result<FileIndexReplaced, DbError>> {
    // Two replaces of one owner run one after the other, thus the delete of the second sees the rows of the first.
    const locked = await tryMutation("fileIndex.replaceProfile.lock", () =>
        client.query({ text: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", values: [`cortex_file_index:${owner.kind}:${ownerId(owner)}`] }),
    );
    if (locked.isErr()) return err(locked.error);
    const deleted = await tryMutation("fileIndex.replaceProfile.delete", async () => {
        const { rowCount } = await client.query({
            text: `DELETE FROM cortex_file_index WHERE ${ownerColumn(owner)} = $1 AND type = ANY($2::text[])`,
            values: [ownerId(owner), [...FILE_INDEX_PROFILE_TYPES]],
        });
        return rowCount ?? 0;
    });
    if (deleted.isErr()) return err(deleted.error);
    let written = 0;
    let refused = 0;
    for await (const page of pages) {
        const result = await upsertFileIndexRows(client, owner, page);
        if (result.isErr()) return err(result.error);
        written += result.value.written;
        refused += result.value.refused;
    }
    return ok({ deleted: deleted.value, written, refused });
}

/** What a replace of the profile rows did: the old rows that it deleted, and the new rows that it wrote and skipped. */
export type FileIndexReplaced = FileIndexWritten & { readonly deleted: number };

/**
 * Replace the profile rows of one owner in one transaction: delete each row of a profile type of the owner, then write
 * the rows of each page. A search sees the old rows until the commit, and the rows of another owner and the rows of
 * another type stay. The caller can give the pages lazily, for example one page for each batch of embeddings, thus the
 * memory of the call stays bounded by a page. A row whose entry is not a staged path is skipped and counted, and the
 * other rows land. An error rolls the transaction back, and so does a throw of `pages`, which reaches the caller.
 */
export function replaceFileIndexProfile(
    pool: Connectable,
    owner: FileIndexOwner,
    pages: Iterable<readonly FileIndexProfileRow[]> | AsyncIterable<readonly FileIndexProfileRow[]>,
): ResultAsync<FileIndexReplaced, DbError> {
    return withTransaction(pool, "fileIndex.replaceProfile", (client) => new ResultAsync(replaceProfileIn(client, owner, pages)));
}

/** Delete each row of an analysis, in one statement, and give the count. */
export function deleteFileIndexOfAnalysis(querier: Querier, analysisId: string): ResultAsync<number, DbError> {
    return tryMutation("fileIndex.deleteAnalysis", async () => {
        const { rowCount } = await querier.query({ text: "DELETE FROM cortex_file_index WHERE analysis_id = $1", values: [analysisId] });
        return rowCount ?? 0;
    });
}

/** Delete each row of a source, in one statement, and give the count. */
export function deleteFileIndexOfSource(querier: Querier, sourceId: string): ResultAsync<number, DbError> {
    return tryMutation("fileIndex.deleteSource", async () => {
        const { rowCount } = await querier.query({ text: "DELETE FROM cortex_file_index WHERE source_id = $1", values: [sourceId] });
        return rowCount ?? 0;
    });
}

/**
 * Delete the rows of the session files of an analysis at a list of entries, and give the count. A session file has an
 * `output` row that no run owns, thus a row of a run stays, the same as in the artifact ledger. Each statement takes
 * at most {@link FILE_INDEX_PAGE_ROWS} entries, and an empty list sends no statement.
 */
export function deleteFileIndexSessionRows(querier: Querier, analysisId: string, entries: readonly string[]): ResultAsync<number, DbError> {
    return pagesOf([...new Set(entries)]).reduce<ResultAsync<number, DbError>>(
        (done, page) =>
            done.andThen((count) =>
                tryMutation("fileIndex.deleteSessionRows", async () => {
                    const { rowCount } = await querier.query({
                        text: `DELETE FROM cortex_file_index
                               WHERE analysis_id = $1 AND type = 'output' AND entry = ANY($2::text[]) AND owner_kind IS DISTINCT FROM 'run'`,
                        values: [analysisId, page],
                    });
                    return count + (rowCount ?? 0);
                }),
            ),
        okAsync(0),
    );
}

/**
 * Delete the rows of the session files of an analysis under a list of folders, and give the count. A folder is a path
 * relative to the root of the analysis with no trailing slash, and a row is under it when its entry starts with the
 * folder and a slash. A row of a run stays. Each statement takes at most {@link FILE_INDEX_PAGE_ROWS} folders, and an
 * empty list sends no statement.
 *
 * Each folder is one range scan of the key `(analysis_id, type, entry)`. The entry is `COLLATE "C"`, and `0` is the
 * character after `/`, thus the range from `<folder>/` to `<folder>0` holds exactly the entries under the folder. The
 * `OFFSET 0` keeps the scan of each folder a separate subquery: as a join, the planner can compare each session row
 * of the analysis with each folder of the page.
 */
export function deleteFileIndexSessionRowsUnder(querier: Querier, analysisId: string, folders: readonly string[]): ResultAsync<number, DbError> {
    return pagesOf([...new Set(folders)]).reduce<ResultAsync<number, DbError>>(
        (done, page) =>
            done.andThen((count) =>
                tryMutation("fileIndex.deleteSessionRowsUnder", async () => {
                    const { rowCount } = await querier.query({
                        text: `DELETE FROM cortex_file_index
                               WHERE id = ANY(ARRAY(
                                   SELECT under.id FROM unnest($2::text[]) AS d(folder)
                                   CROSS JOIN LATERAL (
                                       SELECT id FROM cortex_file_index
                                       WHERE analysis_id = $1 AND type = 'output'
                                         AND entry > (d.folder || '/') AND entry < (d.folder || '0')
                                         AND owner_kind IS DISTINCT FROM 'run'
                                       OFFSET 0
                                   ) AS under
                               ))
                                 AND owner_kind IS DISTINCT FROM 'run'`,
                        values: [analysisId, page],
                    });
                    return count + (rowCount ?? 0);
                }),
            ),
        okAsync(0),
    );
}

/** Move each row of an analysis that names another project to `projectId`, in one statement, and give the count. */
export function moveFileIndexOfAnalysis(querier: Querier, analysisId: string, projectId: string): ResultAsync<number, DbError> {
    return tryMutation("fileIndex.moveAnalysis", async () => {
        const { rowCount } = await querier.query({
            text: "UPDATE cortex_file_index SET project_id = $2, updated_at = now() WHERE analysis_id = $1 AND project_id <> $2",
            values: [analysisId, projectId],
        });
        return rowCount ?? 0;
    });
}

function vectorLiteral(vector: readonly number[]): string {
    return `[${vector.join(",")}]`;
}

const MATCHES: readonly FileIndexMatch[] = ["column", "path", "semantic"];

const HitRowSchema = z.object({
    analysis_id: z.string().nullable(),
    source_id: z.string().nullable(),
    type: z.enum(FILE_INDEX_TYPES),
    entry: z.string(),
    owner_kind: z.enum(FILE_INDEX_OWNER_KINDS).nullable(),
    run_id: z.string().nullable(),
    step_id: z.string().nullable(),
    step_title: z.string().nullable(),
    bundle: z.string().nullable(),
    bundle_title: z.string().nullable(),
    tier: z.enum(FILE_INDEX_TIERS).nullable(),
    description: z.string(),
    data_type: z.string().nullable(),
    format: z.string().nullable(),
    size_bytes: z.string().nullable(),
    details: UnknownRecordSchema.nullable(),
    match_rank: z.number().int().min(0).max(2),
    score: z.number(),
});

/** The owner of a row. The check `cortex_file_index_owner_check` gives each row exactly one owner. */
function ownerOf(row: z.infer<typeof HitRowSchema>): FileIndexHitOwner {
    if (row.analysis_id !== null) return { kind: "analysis", analysisId: row.analysis_id };
    if (row.source_id !== null) return { kind: "source", sourceId: row.source_id };
    throw new Error("a row of the file index has no owner");
}

function hitOf(row: z.infer<typeof HitRowSchema>): FileIndexHit {
    return {
        owner: ownerOf(row),
        type: row.type,
        entry: row.entry,
        match: presentAt(MATCHES, row.match_rank, "the match kind of a rank"),
        score: row.score,
        ownerKind: row.owner_kind,
        runId: row.run_id,
        stepId: row.step_id,
        stepTitle: row.step_title,
        bundle: row.bundle,
        bundleTitle: row.bundle_title,
        tier: row.tier,
        description: row.description,
        dataType: row.data_type,
        format: row.format,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        details: row.details,
    };
}

/** The search as one statement: its text and its values. */
export function fileIndexSearchStatement(query: FileIndexQuery): { readonly text: string; readonly values: unknown[] } {
    const values: unknown[] = [];
    const param = (value: unknown): string => {
        values.push(value);
        return `$${values.length}`;
    };
    const vector = param(vectorLiteral(query.vector));
    const limit = param(query.limit);

    const reach: string[] = [];
    if (query.reach.kind === "source") {
        reach.push(`f.source_id = ${param(query.reach.sourceId)}`);
    } else {
        const { projectId, analysisId, readable, sourceIds } = query.reach;
        reach.push(`f.analysis_id = ${param(analysisId)}`);
        switch (readable.kind) {
            case "all":
                reach.push(`f.project_id = ${param(projectId)}`);
                break;
            case "allExcept":
                reach.push(`(f.project_id = ${param(projectId)} AND f.analysis_id <> ALL(${param([...readable.analysisIds])}::text[]))`);
                break;
            case "only":
                if (readable.analysisIds.length > 0) {
                    reach.push(`(f.project_id = ${param(projectId)} AND f.analysis_id = ANY(${param([...readable.analysisIds])}::text[]))`);
                }
                break;
            default: {
                const exhaustive: never = readable;
                throw new Error(`unknown readable set: ${String(exhaustive)}`);
            }
        }
        if (sourceIds.length > 0) reach.push(`f.source_id = ANY(${param([...sourceIds])}::text[])`);
    }

    const filters = [`(${reach.join(" OR ")})`, `vector_dims(f.embedding) = vector_dims(${vector}::vector)`];
    if (query.includeRaw !== true) filters.push("f.tier IS DISTINCT FROM 'raw'");
    if (query.types !== undefined) filters.push(`f.type = ANY(${param([...query.types])}::text[])`);

    let matchRank = "2";
    if (query.text.length > 0) {
        const text = param(query.text);
        matchRank = `CASE WHEN EXISTS (SELECT FROM unnest(f.columns) AS c(name) WHERE lower(c.name) = lower(${text})) THEN 0
                          WHEN strpos(lower(f.entry COLLATE "default"), lower(${text})) > 0 THEN 1
                          ELSE 2 END`;
    }

    // The rank reads only the columns of the match and the embedding of each row of the reach. The facts of a hit,
    // the description first, are read only for the rows within the limit.
    const text = `SELECT f.analysis_id, f.source_id, f.type, f.entry, f.owner_kind, f.run_id, f.step_id, f.step_title, f.bundle,
                         f.bundle_title, f.tier, left(f.description, ${FILE_INDEX_HIT_DESCRIPTION_CHARS}) AS description,
                         f.data_type, f.format, f.size_bytes::text AS size_bytes, f.details, r.match_rank, 1 - r.distance AS score
                  FROM (SELECT f.id, ${matchRank} AS match_rank, f.embedding <=> ${vector}::vector AS distance
                        FROM cortex_file_index f
                        WHERE ${filters.join("\n                          AND ")}
                        ORDER BY match_rank, distance
                        LIMIT ${limit}) AS r
                  JOIN cortex_file_index f ON f.id = r.id
                  ORDER BY r.match_rank, r.distance`;
    return { text, values };
}

/**
 * The rows that the reach of a view holds, in one statement: first each exact match (a column name equal to the text,
 * then the text as a part of the entry, with no regard to case), then the cosine rank, up to the limit and with no row
 * twice. Each part obeys the same filter: the width of the query vector, the tier, and the types. The rows of the own
 * analysis come with no regard to their project, and the rows of another analysis only from the project of the reach.
 */
export function searchFileIndex(querier: Querier, query: FileIndexQuery): ResultAsync<FileIndexHit[], DbError> {
    if (query.vector.length === 0 || query.limit <= 0) return okAsync([]);
    const statement = fileIndexSearchStatement(query);
    return tryQuery("fileIndex.search", async () => {
        const { rows } = await querier.query({ text: statement.text, values: statement.values });
        return rows.map((row) => hitOf(HitRowSchema.parse(row)));
    });
}

/** The name of the old table of an analysis, or `undefined` when no old table can have that analysis. */
function oldSearchTable(analysisId: string): string | undefined {
    const name = searchIndexName(analysisId);
    return isSqlIdentifier(name) ? name : undefined;
}

/** pgvector and Postgres give "undefined_table" for a table that does not exist. */
const UndefinedTableCause = z.object({ code: z.literal("42P01") });

/** Whether the analysis has an old per-analysis table. */
export function oldSearchTableExists(querier: Querier, analysisId: string): ResultAsync<boolean, DbError> {
    const table = oldSearchTable(analysisId);
    if (table === undefined) return okAsync(false);
    return tryQuery("fileIndex.oldTableExists", async () => {
        // `to_regclass` parses its argument as an identifier, thus the quoted form resolves the same table as the reads.
        const { rows } = await querier.query<{ present: boolean }>({ text: "SELECT to_regclass($1::text) IS NOT NULL AS present", values: [`"${table}"`] });
        return rows[0]?.present ?? false;
    });
}

const OldRowSchema = z.object({ id: z.number().int(), vector_id: z.string(), metadata: UnknownRecordSchema.nullable() });

/**
 * One page of the rows of the old table of an analysis, in the order of their id, after the id `after`. A table that
 * does not exist gives an empty last page.
 */
export function readOldSearchRows(querier: Querier, analysisId: string, after = 0, limit = OLD_SEARCH_PAGE_ROWS): ResultAsync<OldSearchPage, DbError> {
    const table = oldSearchTable(analysisId);
    if (table === undefined) return okAsync({ rows: [], next: null });
    return tryQuery("fileIndex.readOldRows", async () => {
        const { rows } = await querier.query({
            // The name passed `isSqlIdentifier`, the rule that the old writer obeyed, thus it is an identifier.
            text: `SELECT id, vector_id, metadata FROM "${table}" WHERE id > $1 ORDER BY id LIMIT $2`,
            values: [after, limit],
        });
        const page = rows.map((row): OldSearchRow => {
            const parsed = OldRowSchema.parse(row);
            return { id: parsed.id, vectorId: parsed.vector_id, metadata: parsed.metadata ?? {} };
        });
        const last = page.at(-1);
        return { rows: page, next: page.length === limit && last !== undefined ? last.id : null };
    }).orElse((error) => (UndefinedTableCause.safeParse(error.cause).success ? okAsync({ rows: [], next: null }) : err(error)));
}

/**
 * Delete the rows of the old table of an analysis by their id, in one statement, and give the count. The ids come from
 * one page, thus the statement is bounded by a page. A table that does not exist deletes nothing.
 */
export function deleteOldSearchRows(querier: Querier, analysisId: string, ids: readonly number[]): ResultAsync<number, DbError> {
    const table = oldSearchTable(analysisId);
    if (table === undefined || ids.length === 0) return okAsync(0);
    return tryMutation("fileIndex.deleteOldRows", async () => {
        const { rowCount } = await querier.query({ text: `DELETE FROM "${table}" WHERE id = ANY($1::int[])`, values: [[...ids]] });
        return rowCount ?? 0;
    }).orElse((error) => (UndefinedTableCause.safeParse(error.cause).success ? okAsync(0) : err(error)));
}

/** Drop the old table of an analysis, and give whether it existed. A second drop gives `false`. */
export function dropOldSearchTable(querier: Querier, analysisId: string): ResultAsync<boolean, DbError> {
    const table = oldSearchTable(analysisId);
    if (table === undefined) return okAsync(false);
    return oldSearchTableExists(querier, analysisId).andThen((present) =>
        tryMutation("fileIndex.dropOldTable", async () => {
            await querier.query(`DROP TABLE IF EXISTS "${table}"`);
        }).map(() => present),
    );
}
