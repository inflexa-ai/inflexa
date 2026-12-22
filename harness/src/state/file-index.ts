/**
 * The file index of the projects: the rows of `cortex_file_index`, and the per-analysis `search_<analysisId>` tables of
 * an earlier release that a move reads and drops. Each statement that names the index lives in this module, thus a
 * change of the storage form changes this module only.
 *
 * A row has one owner: an analysis or an index root. Its natural key is the owner, the type, and the entry. The project of
 * an analysis is one row of `cortex_file_index_projects`, the record of the analysis, and no row of the index holds it.
 * Thus a move of an analysis to another project changes one record and no row. Each accessor takes the querier of the
 * caller and opens no transaction. The deletes of the rows of the session files are statement texts that the artifact
 * ledger puts into its own delete.
 *
 * Each write that takes a set of rows sends one statement for each page of at most {@link FILE_INDEX_PAGE_ROWS} rows,
 * thus no statement grows with the count of the rows. A write skips each row whose entry breaks the check of the
 * entry ({@link isStagedPath}) before its statement, thus one file with an unusual name costs only its own row. A write
 * removes each control, separator, and bidi format character from the free text of a row ({@link cleanFreeText}),
 * because a hit gives that text to the agents of the other analyses of a project. The search is one statement.
 */

import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import { presentAt, presentFirst } from "../lib/present.js";
import { cleanFreeText } from "../lib/text.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord, UnknownRecordSchema } from "../lib/unknown-containers.js";
import { searchIndexName } from "../workspace/search-config.js";
import type { Querier } from "./db.js";
import { isSqlIdentifier } from "./vector-store.js";

export const FILE_INDEX_TYPES = ["output", "output-group", "summary", "synthesis", "input", "input-group", "input-dimension"] as const;
export type FileIndexType = (typeof FILE_INDEX_TYPES)[number];

/** Whether the entry of a row of this type is the key of a pattern over many files, and not the path of a file. */
export function isPatternType(type: FileIndexType): boolean {
    switch (type) {
        case "output-group":
        case "input-group":
        case "input-dimension":
            return true;
        case "output":
        case "summary":
        case "synthesis":
        case "input":
            return false;
        default: {
            const unhandled: never = type;
            throw new Error(`unhandled type of a row: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** The types that a profile writes. A replace of the profile of an owner deletes exactly these types of that owner. */
export const FILE_INDEX_PROFILE_TYPES = ["input-group", "input-dimension", "input"] as const satisfies readonly FileIndexType[];
export type FileIndexProfileType = (typeof FILE_INDEX_PROFILE_TYPES)[number];

export const FILE_INDEX_TIERS = ["headline", "supporting", "raw"] as const;
export type FileIndexTier = (typeof FILE_INDEX_TIERS)[number];

export const FILE_INDEX_OWNER_KINDS = ["run", "thread", "analysis"] as const;
export type FileIndexOwnerKind = (typeof FILE_INDEX_OWNER_KINDS)[number];

export const FILE_INDEX_PAGE_ROWS = 500;

/** The length of the description that a hit gives. */
export const FILE_INDEX_HIT_DESCRIPTION_CHARS = 400;

/** The most rows that one search ranks within the cost that the spec states. A search past it gives its hits, and the tool logs it. */
export const FILE_INDEX_SEARCH_BOUND = 50_000;

export const OLD_SEARCH_PAGE_ROWS = 500;

export type FileIndexOwner =
    | {
          readonly kind: "analysis";
          readonly analysisId: string;
          /** The project of the scope of the writer. A write records it only for an analysis that has no record yet. */
          readonly projectId: string;
      }
    | { readonly kind: "index_root"; readonly indexRootId: string };

/** One row as a writer gives it. The owner comes from the call, thus one call writes the rows of one owner. */
export type FileIndexRow = {
    readonly type: FileIndexType;
    /** The path relative to the root of the owner for a file, or the key of a pattern. */
    readonly entry: string;
    /** The owner of a file of an analysis, the same as in `cortex_artifacts`. A row of an index root has none. */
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
    /**
     * The facts of a pattern row: the count, the display pattern, the slots. Or `memberOf` on an `output` row that only
     * the note of its group covers: the entry of the `output-group` row of the same owner. The rows that share a group
     * give one semantic hit (see {@link searchFileIndex}).
     */
    readonly details?: Readonly<Record<string, unknown>>;
    readonly embedding: readonly number[];
};

export type FileIndexProfileRow = FileIndexRow & { readonly type: FileIndexProfileType };

/**
 * The rows that the view of a session reads. An analysis scope reads its own rows, the rows of each analysis of
 * its project, and the rows of the index roots of the view. An index root scope reads the rows of its index root only.
 */
export type FileIndexReach =
    | {
          readonly kind: "analysis";
          readonly projectId: string;
          readonly analysisId: string;
          readonly indexRootIds: readonly string[];
      }
    | { readonly kind: "index_root"; readonly indexRootId: string };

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
    /** Analyses whose rows are unavailable to the caller and excluded before ranking and limiting. */
    readonly excludeAnalysisIds?: readonly string[];
};

/** How a hit matched: the query equals one of its column names, the query is a part of its entry, or the cosine rank. */
export type FileIndexMatch = "column" | "path" | "semantic";

export type FileIndexHitOwner = { readonly kind: "analysis"; readonly analysisId: string } | { readonly kind: "index_root"; readonly indexRootId: string };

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

/** The hits of a search, and the count of the rows that it ranked: each row of the reach that its filter takes. */
export type FileIndexSearch = { readonly hits: FileIndexHit[]; readonly ranked: number };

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
 * `cortex_index_root_files_path_check`: at most 1024 bytes of UTF-8, no empty, `.`, or `..` segment (thus no leading and no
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

/** The text with each character that {@link cleanFreeText} removes taken out, and no cut. */
function cleanText(text: string): string {
    return cleanFreeText(text, text.length);
}

function cleanOptionalText(text: string | undefined): string | null {
    return text === undefined ? null : cleanText(text);
}

/** Each text of the facts of a pattern row, keys and values, at each depth, cleaned the same as the free text of a row. */
function cleanFacts(value: unknown): unknown {
    if (typeof value === "string") return cleanText(value);
    if (isUnknownArray(value)) return value.map(cleanFacts);
    const record = parseUnknownRecord(value);
    if (record !== undefined) return Object.fromEntries(Object.entries(record).map(([key, inner]) => [cleanText(key), cleanFacts(inner)]));
    return value;
}

function cleanColumns(columns: readonly string[] | undefined): string[] | null {
    const kept = (columns ?? []).map(cleanText).filter((name) => name !== "");
    return kept.length > 0 ? kept : null;
}

function rowRecord(row: FileIndexRow): Record<string, unknown> {
    return {
        type: row.type,
        entry: row.entry,
        owner_kind: row.ownerKind ?? null,
        run_id: row.runId ?? null,
        step_id: row.stepId ?? null,
        step_title: cleanOptionalText(row.stepTitle),
        bundle: cleanOptionalText(row.bundle),
        bundle_title: cleanOptionalText(row.bundleTitle),
        tier: row.tier ?? null,
        description: cleanText(row.description ?? ""),
        data_type: cleanOptionalText(row.dataType),
        format: cleanOptionalText(row.format),
        size_bytes: row.sizeBytes ?? null,
        columns: cleanColumns(row.columns),
        details: row.details === undefined ? null : cleanFacts(row.details),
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

const ANALYSIS_KEY = "(analysis_id, type, entry) WHERE analysis_id IS NOT NULL";
const INDEX_ROOT_KEY = "(index_root_id, type, entry) WHERE index_root_id IS NOT NULL";

const ROW_COLUMNS = `type text, entry text, owner_kind text, run_id text, step_id text, step_title text, bundle text, bundle_title text,
    tier text, description text, data_type text, format text, size_bytes bigint, columns text[], details jsonb, embedding real[]`;

/**
 * The write of one page of the rows of one kind of owner. The values give the owner first, `$1` the analysis and `$2`
 * its project, or `$1` the index root, then the rows.
 *
 * A write of the rows of an analysis records the project of the analysis only when the analysis has no record. Thus a
 * writer whose scope started before a move never moves the analysis back. The record and the rows are one statement,
 * and the foreign key of each row finds the record at the end of the statement.
 */
function insertText(kind: FileIndexOwner["kind"], onConflict: string): string {
    const analysis = kind === "analysis";
    const record = analysis
        ? `WITH record AS (INSERT INTO cortex_file_index_projects (analysis_id, project_id) VALUES ($1, $2) ON CONFLICT (analysis_id) DO NOTHING)\n`
        : "";
    return `${record}INSERT INTO cortex_file_index (${analysis ? "analysis_id" : "index_root_id"}, ${ROW_FIELDS.join(", ")}, embedding)
            SELECT $1, ${ROW_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector
            FROM json_to_recordset(${analysis ? "$3" : "$2"}::json) AS r(${ROW_COLUMNS})
            ON CONFLICT ${analysis ? ANALYSIS_KEY : INDEX_ROOT_KEY} ${onConflict}`;
}

/** The record of an owner: it holds the newest generation of a replace of the profile rows of the owner. */
function recordOf(kind: FileIndexOwner["kind"]): { readonly table: string; readonly key: string } {
    return kind === "analysis" ? { table: "cortex_file_index_projects", key: "analysis_id" } : { table: "cortex_index_root_profiles", key: "index_root_id" };
}

/**
 * The write of one page of a replace: `$1` the owner, `$2` the rows, `$3` the generation of the replace. The page
 * writes only while the record of the owner holds no newer generation, and the guard holds a share lock on the record
 * for the rest of the statement. Thus the start of a newer replace, which sets the record, waits for a page that began
 * before it and finds that page committed, and each page that begins after it writes nothing. The record is there
 * already, because the start of the replace made it, thus the statement makes none.
 */
function replacePageText(kind: FileIndexOwner["kind"]): string {
    const analysis = kind === "analysis";
    const { table, key } = recordOf(kind);
    return `INSERT INTO cortex_file_index (${analysis ? "analysis_id" : "index_root_id"}, ${ROW_FIELDS.join(", ")}, embedding, generation)
            SELECT $1, ${ROW_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector, $3::bigint
            FROM json_to_recordset($2::json) AS r(${ROW_COLUMNS})
            WHERE EXISTS (SELECT FROM ${table} WHERE ${key} = $1 AND index_generation <= $3::bigint FOR SHARE)
            ON CONFLICT ${analysis ? ANALYSIS_KEY : INDEX_ROOT_KEY} DO UPDATE SET
              ${ROW_FIELDS.map((field) => `${field} = EXCLUDED.${field}`).join(", ")}, embedding = EXCLUDED.embedding, generation = EXCLUDED.generation, updated_at = now()`;
}

const UPDATE_EACH_FIELD = `DO UPDATE SET
              ${ROW_FIELDS.map((field) => `${field} = EXCLUDED.${field}`).join(", ")}, embedding = EXCLUDED.embedding, updated_at = now()`;

const UPSERT_ANALYSIS_ROWS = insertText("analysis", UPDATE_EACH_FIELD);
const UPSERT_ANALYSIS_ROWS_KEEPING_RUN_ROWS = insertText("analysis", `${UPDATE_EACH_FIELD} WHERE cortex_file_index.owner_kind IS DISTINCT FROM 'run'`);
const INSERT_ABSENT_ANALYSIS_ROWS = insertText("analysis", "DO NOTHING");
const UPSERT_INDEX_ROOT_ROWS = insertText("index_root", UPDATE_EACH_FIELD);
const INSERT_ABSENT_INDEX_ROOT_ROWS = insertText("index_root", "DO NOTHING");

const REPLACE_ANALYSIS_PROFILE_ROWS = replacePageText("analysis");
const REPLACE_INDEX_ROOT_PROFILE_ROWS = replacePageText("index_root");

/** How a write treats a row that its key already has. */
export type FileIndexUpsertOptions = {
    /** Leave a row of a run as it is, the same as the artifact ledger does for a session write of a file of a run. */
    readonly keepRunRows?: boolean;
    /** Leave each row that its key already has, of a run or not: the write adds only the rows whose key is absent. */
    readonly keepExistingRows?: boolean;
};

/** What a write of rows did: the rows that it wrote, and the rows that it skipped because their entry breaks the check. */
export type FileIndexWritten = { readonly written: number; readonly refused: number };

function ownerValues(owner: FileIndexOwner): string[] {
    return owner.kind === "analysis" ? [owner.analysisId, owner.projectId] : [owner.indexRootId];
}

function upsertStatement(owner: FileIndexOwner, options: FileIndexUpsertOptions): string {
    if (owner.kind === "index_root") return options.keepExistingRows === true ? INSERT_ABSENT_INDEX_ROOT_ROWS : UPSERT_INDEX_ROOT_ROWS;
    if (options.keepExistingRows === true) return INSERT_ABSENT_ANALYSIS_ROWS;
    return options.keepRunRows === true ? UPSERT_ANALYSIS_ROWS_KEEPING_RUN_ROWS : UPSERT_ANALYSIS_ROWS;
}

/** One statement of `text` over one page: the values of the owner come first, then the rows, then `more`. */
function writePage(
    querier: Querier,
    ownerArgs: readonly unknown[],
    page: readonly FileIndexRow[],
    text: string,
    more: readonly unknown[],
): ResultAsync<number, DbError> {
    return tryMutation("fileIndex.upsert", async () => {
        const { rowCount } = await querier.query({ text, values: [...ownerArgs, JSON.stringify(page.map(rowRecord)), ...more] });
        return rowCount ?? 0;
    });
}

function writeRows(
    querier: Querier,
    ownerArgs: readonly unknown[],
    rows: readonly FileIndexRow[],
    text: string,
    more: readonly unknown[] = [],
): ResultAsync<FileIndexWritten, DbError> {
    const accepted = rows.filter((row) => isStagedPath(row.entry));
    return pagesOf(latestByKey(accepted))
        .reduce<ResultAsync<number, DbError>>(
            (done, page) => done.andThen((count) => writePage(querier, ownerArgs, page, text, more).map((written) => count + written)),
            okAsync(0),
        )
        .map((written) => ({ written, refused: rows.length - accepted.length }));
}

/**
 * Write the rows of one owner on their natural key, one page after the other, and stop at the first error: a row whose
 * key has a row gets the new values, unless the options keep that row. A key that the call names twice keeps its last
 * row. A row whose entry is not a staged path ({@link isStagedPath}) is skipped before the statement and counted. The
 * project of an analysis owner is recorded only when the analysis has no record, and a write never changes a record
 * ({@link moveFileIndexOfAnalysis} does). Gives the count of the rows written and the count of the rows skipped.
 */
export function upsertFileIndexRows(
    querier: Querier,
    owner: FileIndexOwner,
    rows: readonly FileIndexRow[],
    options: FileIndexUpsertOptions = {},
): ResultAsync<FileIndexWritten, DbError> {
    return writeRows(querier, ownerValues(owner), rows, upsertStatement(owner, options));
}

function ownerColumn(owner: FileIndexOwner): "analysis_id" | "index_root_id" {
    return owner.kind === "analysis" ? "analysis_id" : "index_root_id";
}

function ownerId(owner: FileIndexOwner): string {
    return owner.kind === "analysis" ? owner.analysisId : owner.indexRootId;
}

/** What a replace of the profile rows did: the rows that it wrote and skipped, and the old rows that its end deleted. */
export type FileIndexReplaced = FileIndexWritten & { readonly deleted: number };

/**
 * The start of a replace: take a generation from the sequence, and set it on the record of the owner when it is newer
 * than the generation that the record holds. One statement does both, thus no replace of the owner takes a generation
 * and sets the record in a different order than another one. A replace of an analysis makes the record of the
 * analysis when it has none (`$2` is the project), and a replace of an index root needs the profile row of its index root.
 */
function startReplaceText(owner: FileIndexOwner): string {
    const taken = `WITH taken AS (SELECT nextval('cortex_file_index_generation') AS generation)`;
    if (owner.kind === "analysis") {
        return `${taken}, record AS (
                    INSERT INTO cortex_file_index_projects (analysis_id, project_id, index_generation)
                    SELECT $1, $2, taken.generation FROM taken
                    ON CONFLICT (analysis_id) DO UPDATE SET index_generation = GREATEST(cortex_file_index_projects.index_generation, EXCLUDED.index_generation)
                    RETURNING 1)
                SELECT taken.generation::text AS generation, (SELECT count(*) FROM record)::int AS records FROM taken`;
    }
    return `${taken}, record AS (
                UPDATE cortex_index_root_profiles SET index_generation = GREATEST(index_generation, taken.generation)
                FROM taken WHERE index_root_id = $1
                RETURNING 1)
            SELECT taken.generation::text AS generation, (SELECT count(*) FROM record)::int AS records FROM taken`;
}

/**
 * The end of a replace: delete each profile row of the owner `$1` that is older than the generation `$3` of the
 * replace, when the record of the owner holds no newer generation. A replace that a newer one overtook deletes nothing:
 * the newer replace deletes the same rows at its end, and until then a search sees the old row of a key that the
 * newer replace did not write yet.
 */
function deleteOlderProfileRowsText(owner: FileIndexOwner): string {
    const column = ownerColumn(owner);
    const { table, key } = recordOf(owner.kind);
    return `DELETE FROM cortex_file_index
            WHERE ${column} = $1 AND type = ANY($2::text[]) AND (generation IS NULL OR generation < $3::bigint)
              AND EXISTS (SELECT FROM ${table} WHERE ${key} = $1 AND index_generation <= $3::bigint)`;
}

async function replaceProfile(
    querier: Querier,
    owner: FileIndexOwner,
    pages: Iterable<readonly FileIndexProfileRow[]> | AsyncIterable<readonly FileIndexProfileRow[]>,
): Promise<Result<FileIndexReplaced, DbError>> {
    const generation = await tryMutation("fileIndex.replaceProfile.start", async () => {
        const { rows } = await querier.query<{ generation: string; records: number }>({
            text: startReplaceText(owner),
            values: owner.kind === "analysis" ? [owner.analysisId, owner.projectId] : [owner.indexRootId],
        });
        const started = presentFirst(rows, "the generation of a replace");
        if (started.records === 0) throw new Error(`the owner of the replace has no record: ${ownerId(owner)}`);
        return started.generation;
    });
    if (generation.isErr()) return err(generation.error);
    const statement = owner.kind === "analysis" ? REPLACE_ANALYSIS_PROFILE_ROWS : REPLACE_INDEX_ROOT_PROFILE_ROWS;
    let written = 0;
    let refused = 0;
    for await (const page of pages) {
        const result = await writeRows(querier, [ownerId(owner)], page, statement, [generation.value]);
        if (result.isErr()) return err(result.error);
        written += result.value.written;
        refused += result.value.refused;
    }
    const deleted = await tryMutation("fileIndex.replaceProfile.delete", async () => {
        const { rowCount } = await querier.query({
            text: deleteOlderProfileRowsText(owner),
            values: [ownerId(owner), [...FILE_INDEX_PROFILE_TYPES], generation.value],
        });
        return rowCount ?? 0;
    });
    if (deleted.isErr()) return err(deleted.error);
    return ok({ deleted: deleted.value, written, refused });
}

/**
 * Replace the profile rows of one owner with the rows of the pages. Each statement commits alone, thus no transaction,
 * lock, or deleted row stays open while the caller makes the next page, for example with a call to the embedding
 * provider. The caller can give the pages lazily, thus the memory of the call stays bounded by a page.
 *
 * The replace takes a new generation from a sequence, and sets it on the record of its owner at its start, also when it
 * gives no page. The record is the record of the project of an analysis, which the start makes when the analysis has
 * none, and the profile row of an index root, which must exist: an index root with no profile row gives the error of the start,
 * and the replace writes nothing. Each row that a page writes holds the generation, and a page writes only while the
 * record holds no newer generation. Thus a page of an older replace, also one that comes after a newer replace ended
 * with no row at all, writes nothing. At the end, one statement deletes each profile row of the owner that is older
 * than the generation, when no newer replace started: the rows that the new profile does not have. Thus after two
 * replaces of one owner end, in any order, the owner holds exactly the rows of the one that started later. The rows of
 * another owner and the rows of another type stay.
 *
 * A row whose entry is not a staged path is skipped and counted, and the other rows land. An error stops the replace
 * before its delete, and so does a throw of `pages`, which reaches the caller. Then the rows of the pages that landed
 * stay next to the old rows of the other keys, until the next replace of the owner deletes the old rows.
 *
 * The caller runs one replace of an owner at a time: the ledger of the profiles admits one running profile for each
 * owner. Two replaces of one owner that run at once, for example the body of a cancelled profile and the next profile,
 * do not mix their rows: after both end, the owner holds exactly the rows of the replace that started later, also
 * when the profile of the other replace is newer.
 */
export function replaceFileIndexProfile(
    querier: Querier,
    owner: FileIndexOwner,
    pages: Iterable<readonly FileIndexProfileRow[]> | AsyncIterable<readonly FileIndexProfileRow[]>,
): ResultAsync<FileIndexReplaced, DbError> {
    return new ResultAsync(replaceProfile(querier, owner, pages));
}

/**
 * Delete the record of the project of an analysis, in one statement: the foreign key deletes each row of the analysis
 * (`ON DELETE CASCADE`) at the end of the statement. The cascade takes each row of a writer whose statement ended before
 * the delete: a writer that committed, or a writer that holds the record, for which the delete waits. A writer whose
 * statement does not end before the delete fails on the foreign key, or it makes a new record and new rows after the
 * purge commits. Thus each writer of the analysis ends before the purge starts (`purge-analysis.ts`).
 */
export function deleteFileIndexOfAnalysis(querier: Querier, analysisId: string): ResultAsync<void, DbError> {
    return tryMutation("fileIndex.deleteAnalysis", async () => {
        await querier.query({ text: "DELETE FROM cortex_file_index_projects WHERE analysis_id = $1", values: [analysisId] });
    });
}

/** Delete each row of a set of index roots, in one statement, and give the count. An empty set sends no statement. */
export function deleteFileIndexOfIndexRoots(querier: Querier, indexRootIds: readonly string[]): ResultAsync<number, DbError> {
    if (indexRootIds.length === 0) return okAsync(0);
    return tryMutation("fileIndex.deleteIndexRoots", async () => {
        const { rowCount } = await querier.query({ text: "DELETE FROM cortex_file_index WHERE index_root_id = ANY($1::text[])", values: [[...indexRootIds]] });
        return rowCount ?? 0;
    });
}

/**
 * The delete of the rows of the session files of the analysis `$1` at the entries `$2` (`text[]`). A session file has
 * an `output` row that no run owns, thus a row of a run stays, the same as in the artifact ledger. The ledger puts the
 * text in the `WITH` of its own delete, thus one statement deletes the rows of the ledger and of the index, or neither.
 */
export const DELETE_FILE_INDEX_SESSION_ROWS_AT = `DELETE FROM cortex_file_index
    WHERE analysis_id = $1 AND type = 'output' AND entry = ANY($2::text[]) AND owner_kind IS DISTINCT FROM 'run'`;

/**
 * The delete of the rows of the session files of the analysis `$1` under the folders `$2` (`text[]`), the same as
 * {@link DELETE_FILE_INDEX_SESSION_ROWS_AT}. A folder is a path relative to the root of the analysis with no trailing
 * slash, and a row is under it when its entry starts with the folder and a slash.
 *
 * Each folder is one range scan of the key `(analysis_id, type, entry)`. The entry is `COLLATE "C"`, and `0` is the
 * character after `/`, thus the range from `<folder>/` to `<folder>0` holds exactly the entries under the folder. The
 * `OFFSET 0` keeps the scan of each folder a separate subquery: as a join, the planner can compare each session row
 * of the analysis with each folder of the list.
 */
export const DELETE_FILE_INDEX_SESSION_ROWS_UNDER = `DELETE FROM cortex_file_index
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
      AND owner_kind IS DISTINCT FROM 'run'`;

/**
 * Move an analysis to `projectId`: set the record of its project, in one statement on the key of the record. Gives
 * `true` when the project of the analysis changed or the analysis got its first record, and `false` when the record
 * names the project already. No row of the index changes, because the search finds the rows of an analysis through its
 * record.
 *
 * The move runs at each open of a message, and nearly each call changes nothing. Then the `NOT EXISTS` gives the
 * insert no row, and the statement reads the record and writes nothing: no lock, no transaction id, and no WAL. With
 * no guard, `ON CONFLICT DO UPDATE ... WHERE` locks the record also when its condition is false.
 */
export function moveFileIndexOfAnalysis(querier: Querier, analysisId: string, projectId: string): ResultAsync<boolean, DbError> {
    return tryMutation("fileIndex.moveAnalysis", async () => {
        const { rowCount } = await querier.query({
            text: `INSERT INTO cortex_file_index_projects (analysis_id, project_id)
                   SELECT $1::text, $2::text
                   WHERE NOT EXISTS (SELECT FROM cortex_file_index_projects WHERE analysis_id = $1::text AND project_id = $2::text)
                   ON CONFLICT (analysis_id) DO UPDATE SET project_id = EXCLUDED.project_id
                   WHERE cortex_file_index_projects.project_id IS DISTINCT FROM EXCLUDED.project_id`,
            values: [analysisId, projectId],
        });
        return (rowCount ?? 0) > 0;
    });
}

function vectorLiteral(vector: readonly number[]): string {
    return `[${vector.join(",")}]`;
}

const MATCHES: readonly FileIndexMatch[] = ["column", "path", "semantic"];

const HitRowSchema = z.object({
    analysis_id: z.string().nullable(),
    index_root_id: z.string().nullable(),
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
    ranked_rows: z.number().int().min(0),
});

/** The owner of a row. The check `cortex_file_index_owner_check` gives each row exactly one owner. */
function ownerOf(row: z.infer<typeof HitRowSchema>): FileIndexHitOwner {
    if (row.analysis_id !== null) return { kind: "analysis", analysisId: row.analysis_id };
    if (row.index_root_id !== null) return { kind: "index_root", indexRootId: row.index_root_id };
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
    if (query.reach.kind === "index_root") {
        reach.push(`f.index_root_id = ${param(query.reach.indexRootId)}`);
    } else {
        const { projectId, analysisId, indexRootIds } = query.reach;
        reach.push(`f.analysis_id = ${param(analysisId)}`);
        // An array of the records, not `IN (SELECT ...)` or `EXISTS`: inside the `OR`, a subquery is a filter on each
        // row, and the planner scans the whole table (a parallel scan of 1,000,000 rows). The array is computed once,
        // and it is the key of one scan of the key of the rows of the analyses.
        reach.push(`f.analysis_id = ANY(ARRAY(SELECT p.analysis_id FROM cortex_file_index_projects p WHERE p.project_id = ${param(projectId)}))`);
        if (indexRootIds.length > 0) reach.push(`f.index_root_id = ANY(${param([...indexRootIds])}::text[])`);
    }

    const filters = [`(${reach.join(" OR ")})`, `vector_dims(f.embedding) = vector_dims(${vector}::vector)`];
    if (query.excludeAnalysisIds !== undefined && query.excludeAnalysisIds.length > 0) {
        filters.push(`(f.analysis_id IS NULL OR NOT (f.analysis_id = ANY(${param([...query.excludeAnalysisIds])}::text[])))`);
    }
    if (query.includeRaw !== true) filters.push("f.tier IS DISTINCT FROM 'raw'");
    if (query.types !== undefined) filters.push(`f.type = ANY(${param([...query.types])}::text[])`);

    let matchRank = "2";
    if (query.text.length > 0) {
        const text = param(query.text);
        const onColumn = `EXISTS (SELECT FROM unnest(f.columns) AS c(name) WHERE lower(c.name) = lower(${text}))`;
        const onPath = `strpos(lower(f.entry COLLATE "default"), lower(${text})) > 0`;
        matchRank = `CASE WHEN ${onColumn} THEN 0
                          WHEN ${onPath} THEN 1
                          ELSE 2 END`;
    }

    // The rank reads only the filter, match, and group columns and the embedding of each row of the reach. The facts of
    // a hit, the description first, are read only for the rows within the limit. The materialized set holds no
    // embedding, and the count reads it: a window count over the scan holds the embedding of each row instead, because
    // the planner computes the distance above a window (304 MB on disk for 50,000 rows of 1536 dimensions).
    //
    // `places` orders the rows of one group: its own row, then the files with no exact match, nearest first. Only the
    // first one can be the semantic hit of the group. An exact match is a hit at each place. The window reads the rows
    // of the groups only, thus a search of files with no group sorts nothing for it.
    const text = `WITH ranked AS MATERIALIZED (
                      SELECT f.id, ${matchRank} AS match_rank, f.embedding <=> ${vector}::vector AS distance,
                             f.analysis_id, f.index_root_id, f.type = 'output-group' AS is_group_row,
                             CASE WHEN f.type = 'output-group' THEN f.entry ELSE f.details ->> 'memberOf' END AS group_entry
                      FROM cortex_file_index f
                      WHERE ${filters.join("\n                        AND ")}),
                  places AS (
                      SELECT id, match_rank, distance,
                             row_number() OVER (PARTITION BY analysis_id, index_root_id, group_entry
                                                ORDER BY is_group_row DESC, match_rank < 2, distance, id) AS place
                      FROM ranked
                      WHERE group_entry IS NOT NULL),
                  hits AS (
                      SELECT id, match_rank, distance FROM ranked WHERE group_entry IS NULL OR match_rank < 2
                      UNION ALL
                      SELECT id, match_rank, distance FROM places WHERE place = 1 AND match_rank = 2)
                  SELECT f.analysis_id, f.index_root_id, f.type, f.entry, f.owner_kind, f.run_id, f.step_id, f.step_title, f.bundle,
                         f.bundle_title, f.tier, left(f.description, ${FILE_INDEX_HIT_DESCRIPTION_CHARS}) AS description,
                         f.data_type, f.format, f.size_bytes::text AS size_bytes, f.details, h.match_rank, 1 - h.distance AS score,
                         (SELECT count(*)::int FROM ranked) AS ranked_rows
                  FROM (SELECT id, match_rank, distance FROM hits ORDER BY match_rank, distance LIMIT ${limit}) AS h
                  JOIN cortex_file_index f ON f.id = h.id
                  ORDER BY h.match_rank, h.distance`;
    return { text, values };
}

/**
 * The rows that the reach of a view holds, in one statement: first each exact match (a column name equal to the text,
 * then the text as a part of the entry, with no regard to case), then the cosine rank, up to the limit and with no row
 * twice. Each part obeys the same filter: the width of the query vector, the tier, and the types. The rows of one owner
 * that share a group (the `output-group` row, and each row whose `details.memberOf` is its entry) give one semantic hit:
 * the row of the group when the filter takes it, else the nearest of the files with no exact match. Each exact match is
 * a hit of its own. The rows of the own analysis come with no regard to its project, and the rows of another analysis
 * only when its record names the project of the reach.
 * Gives the count of the rows that the statement ranked, thus a caller sees a reach past {@link FILE_INDEX_SEARCH_BOUND}.
 */
export function searchFileIndex(querier: Querier, query: FileIndexQuery): ResultAsync<FileIndexSearch, DbError> {
    if (query.vector.length === 0 || query.limit <= 0) return okAsync({ hits: [], ranked: 0 });
    const statement = fileIndexSearchStatement(query);
    return tryQuery("fileIndex.search", async () => {
        const { rows } = await querier.query({ text: statement.text, values: statement.values });
        const parsed = rows.map((row) => HitRowSchema.parse(row));
        // A statement that ranks no row gives no row, thus the count rides on each hit.
        return { hits: parsed.map(hitOf), ranked: parsed[0]?.ranked_rows ?? 0 };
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
