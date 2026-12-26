/**
 * The items: the rows of `cortex_items`, one for each file and each dataset that a session can read, and the record of
 * the project of each analysis (`cortex_analysis_projects`).
 *
 * An item has one owner, an analysis or an index root, and its key is the owner and the path. Its `origin` says who
 * wrote the file. A `listed` item holds the version that the host gave. A `step`, `run`, `thread`, or `analysis` item
 * is a file that the harness wrote for an analysis. A check of the table gives each row the columns of its origin.
 *
 * Each write and read of a set goes in pages of at most {@link ITEM_PAGE_ROWS} rows. A write skips each path that
 * breaks the rule of the table ({@link isItemPath}), thus one file with an unusual name costs only its own row. Each
 * accessor takes the querier of the caller and opens no transaction, except {@link replaceStepItems}, which takes a
 * pool.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";

import { isMemberOf, type FolderDatasetKind, type FolderShape } from "../input-scan/datasets.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { cleanFreeText } from "../lib/text.js";
import type { Querier } from "./db.js";
import { ArtifactRowSchema, ArtifactTemplateSchema, type ArtifactOwnerKind, type ArtifactRole, type ArtifactRow, type ArtifactTemplate } from "./schema.js";

export type ItemOwner = { readonly kind: "analysis"; readonly analysisId: string } | { readonly kind: "index_root"; readonly indexRootId: string };

/** The owner of a write of an analysis. The project is that of the scope of the writer. */
export type AnalysisOwner = { readonly kind: "analysis"; readonly analysisId: string; readonly projectId: string };

export type WriteOwner = AnalysisOwner | { readonly kind: "index_root"; readonly indexRootId: string };

export type DatasetKind = "zarr" | "10x" | "indexed" | "dicom";

export type ItemShape = { readonly kind: "file" } | ({ readonly kind: "dataset"; readonly members: number } & (FolderShape | { readonly dataset: "indexed" }));

/** The shape of the item of a step: a file, or a folder that is one dataset. The path of the folder is the path of the item. */
export type StepItemShape = { readonly kind: "file" } | ({ readonly kind: "dataset"; readonly members: number } & FolderShape);

/** `null` columns: nobody read the header. */
export type ItemFacts = {
    readonly path: string;
    readonly sizeBytes: number;
    readonly format: string | null;
    readonly columns: readonly string[] | null;
};

/**
 * A file that the harness did not write: the host gives its version, and its key when it knows one. A `null` key says
 * nothing, and it removes no stored key.
 */
export type ListedItem = ItemFacts & ItemShape & { readonly version: string; readonly modifiedAt: string; readonly fileKey: string | null };

export type StoredListedItem = Pick<ItemFacts, "path" | "sizeBytes"> & ItemShape & { readonly version: string; readonly fileKey: string | null };

export type ItemOrigin =
    | {
          readonly by: "step";
          readonly runId: string;
          readonly stepId: string;
          readonly stepTitle: string;
          readonly role: "output" | "summary";
          readonly hash: string;
          readonly artifactType: string;
          readonly template: ArtifactTemplate | null;
          /** The path of the target below the analysis, for a result that is a link. */
          readonly linkTarget: string | null;
      }
    | { readonly by: "run"; readonly runId: string; readonly role: "synthesis" }
    | { readonly by: "thread"; readonly threadId: string; readonly hash: string };

/** A file that the harness wrote for an analysis. */
export type WrittenItem = ItemFacts & { readonly origin: ItemOrigin };

/**
 * A file of an analysis that the host stored: its path below the analysis, and the version, the size, and the key of the
 * stored copy.
 */
export type StoredFile = { readonly path: string; readonly version: string; readonly sizeBytes: number; readonly fileKey: string | null };

/** A written item of one kind of writer. */
export type ItemOf<By extends ItemOrigin["by"]> = ItemFacts & { readonly origin: Extract<ItemOrigin, { readonly by: By }> } & (By extends "step"
        ? StepItemShape
        : unknown);

/** The rows that a write wrote, and the rows that it skipped. */
export type Written = { readonly written: number; readonly refused: number };

export const ITEM_PAGE_ROWS = 1000;

/** The most bytes of a path, below the limit of a B-tree entry of the key. */
const PATH_MAX_BYTES = 1024;

// oxlint-disable-next-line no-control-regex, eslint-js/no-restricted-syntax -- matching control characters is the intent: the class is the class of the check, with NUL and a lone surrogate added, and no builtin tests a set of code points.
const REFUSED_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff\\\p{Cs}]/u;

/**
 * Whether a path obeys the check of the path of an item, a note, and a download: at most 1024 bytes of UTF-8, no empty,
 * `.`, or `..` segment (thus no leading and no trailing slash), and no control character, line or paragraph separator,
 * bidi format character, byte order mark, or backslash. The predicate also refuses NUL and a lone surrogate, because a
 * text value cannot hold them and the statement fails before a check runs.
 */
export function isItemPath(path: string): boolean {
    return (
        Buffer.byteLength(path, "utf8") <= PATH_MAX_BYTES &&
        path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..") &&
        !REFUSED_CHARACTERS.test(path)
    );
}

/** The most characters of the key of a file. */
const FILE_KEY_MAX_CHARS = 200;

/** Whether a text can be the key of a file: 1 to 200 characters that a text value of the database can hold. */
export function isFileKey(key: string): boolean {
    // oxlint-disable-next-line no-control-regex, eslint-js/no-restricted-syntax -- NUL and a lone surrogate are the code points that a text value cannot hold.
    return key !== "" && !/[\u0000\p{Cs}]/u.test(key) && Array.from(key).length <= FILE_KEY_MAX_CHARS;
}

function keyOrNull(key: string | null): string | null {
    return key !== null && isFileKey(key) ? key : null;
}

export function pagesOf<T>(items: readonly T[]): T[][] {
    const pages: T[][] = [];
    for (let start = 0; start < items.length; start += ITEM_PAGE_ROWS) pages.push(items.slice(start, start + ITEM_PAGE_ROWS));
    return pages;
}

/** Run `run` for each page of `items` in order, stop at the first error, and give the answers in that order. */
export function eachPage<T, R>(items: readonly T[], run: (page: T[]) => ResultAsync<R, DbError>): ResultAsync<R[], DbError> {
    return pagesOf(items).reduce<ResultAsync<R[], DbError>>((done, page) => done.andThen((all) => run(page).map((one) => [...all, one])), okAsync([]));
}

export function sumOf(counts: readonly number[]): number {
    return counts.reduce((sum, count) => sum + count, 0);
}

/** Free text with each character that {@link cleanFreeText} removes taken out, and no cut. */
export function cleanText(text: string): string {
    return cleanFreeText(text, text.length);
}

/** The names of the columns of a table, cleaned, or `null` when none stays. */
export function cleanColumns(columns: readonly string[] | null): string[] | null {
    const kept = (columns ?? []).map(cleanText).filter((name) => name !== "");
    return kept.length > 0 ? kept : null;
}

export function ownerIdOf(owner: ItemOwner): string {
    return owner.kind === "analysis" ? owner.analysisId : owner.indexRootId;
}

/** The last entry of each path that obeys the rule, because one statement can change a row only once. */
function writablePaths<T extends { readonly path: string }>(rows: readonly T[]): { readonly kept: T[]; readonly refused: number } {
    const accepted = rows.filter((row) => isItemPath(row.path));
    return { kept: [...new Map(accepted.map((row) => [row.path, row] as const)).values()], refused: rows.length - accepted.length };
}

/**
 * The record of the project of an analysis, `$1` the analysis and `$2` its project, only when it has none. Thus a
 * writer whose scope started before a move never moves the analysis back.
 */
export const RECORD_OF_ANALYSIS = `record AS (INSERT INTO cortex_analysis_projects (analysis_id, project_id) VALUES ($1, $2) ON CONFLICT (analysis_id) DO NOTHING)`;

/**
 * A share of the lock of the profile row of the index root `$1`, taken before the first row. A removal of the root
 * locks that row first, thus it cannot deadlock with a write of many rows. It gives no row when the profile is gone.
 */
export const ROOT_SHARE = "SELECT FROM cortex_index_root_profiles WHERE index_root_id = $1 FOR KEY SHARE";

/** {@link ROOT_SHARE} as a condition of a write, which holds also when the profile is gone. */
export const ROOT_HELD = `(SELECT count(*) FROM (${ROOT_SHARE}) AS root) >= 0`;

const PAGE_FIELDS = "path text, size_bytes bigint, format text, columns text[]";

function factsRecord(item: ItemFacts): Record<string, unknown> {
    return {
        path: item.path,
        size_bytes: item.sizeBytes,
        format: item.format === null ? null : cleanText(item.format),
        columns: cleanColumns(item.columns),
    };
}

type ShapeRecord = { readonly shape: "file" | DatasetKind; readonly members: number | null; readonly any_slice_name: boolean };

function shapeRecord(item: ItemShape): ShapeRecord {
    if (item.kind === "file") return { shape: "file", members: null, any_slice_name: false };
    return { shape: item.dataset, members: item.members, any_slice_name: item.dataset === "dicom" && item.anySliceName };
}

/** The checks of the table give `members` to each shape but a file, and permit `any_slice_name` only for `dicom`. */
type ShapeColumns =
    | { shape: "file"; members: null; any_slice_name: false }
    | { shape: Exclude<DatasetKind, "dicom">; members: number; any_slice_name: false }
    | { shape: "dicom"; members: number; any_slice_name: boolean };

function shapeOf(row: ShapeColumns): ItemShape {
    if (row.shape === "file") return { kind: "file" };
    if (row.shape === "dicom") return { kind: "dataset", dataset: row.shape, members: row.members, anySliceName: row.any_slice_name };
    return { kind: "dataset", dataset: row.shape, members: row.members };
}

/**
 * Whether the row of the nearest item names the asked file: the item is at the path, or the file is a member of the folder
 * of the item.
 */
function namesFile(row: { path: string; item: string; shape: "file" | DatasetKind; any_slice_name: boolean }): boolean {
    if (row.item === row.path) return true;
    if (row.shape === "file" || row.shape === "indexed") return false;
    const shape: FolderShape = row.shape === "dicom" ? { dataset: row.shape, anySliceName: row.any_slice_name } : { dataset: row.shape };
    return isMemberOf(shape, row.path.slice(row.item.length + 1));
}

const UPSERT_STEP_ITEMS = `WITH ${RECORD_OF_ANALYSIS}
    INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, members, any_slice_name, size_bytes, format, columns, hash, run_id, step_id, step_title, role, artifact_type, template, link_target)
    SELECT 'analysis', $1, r.path, 'step', r.shape, r.members, r.any_slice_name, r.size_bytes, r.format, r.columns, r.hash, r.run_id, r.step_id, r.step_title, r.role, r.artifact_type, r.template, r.link_target
    FROM json_to_recordset($3::json)
        AS r(${PAGE_FIELDS}, shape text, members int, any_slice_name boolean, hash text, run_id text, step_id text, step_title text, role text, artifact_type text, template jsonb, link_target text)
    ORDER BY r.path COLLATE "C"
    ON CONFLICT (owner_id, owner_kind, path) DO UPDATE SET
        origin = 'step', shape = EXCLUDED.shape, members = EXCLUDED.members, any_slice_name = EXCLUDED.any_slice_name, version = NULL, modified_at = NULL, thread_id = NULL,
        stored_version = CASE WHEN cortex_items.hash = EXCLUDED.hash THEN cortex_items.stored_version END,
        stored_index_root_id = CASE WHEN cortex_items.hash = EXCLUDED.hash THEN cortex_items.stored_index_root_id END,
        size_bytes = EXCLUDED.size_bytes, format = EXCLUDED.format, columns = EXCLUDED.columns, hash = EXCLUDED.hash,
        run_id = EXCLUDED.run_id, step_id = EXCLUDED.step_id, step_title = EXCLUDED.step_title, role = EXCLUDED.role,
        artifact_type = EXCLUDED.artifact_type, template = EXCLUDED.template, link_target = EXCLUDED.link_target,
        artifact_id = CASE WHEN EXCLUDED.shape = 'file' THEN cortex_items.artifact_id END,
        file_id = CASE WHEN EXCLUDED.shape = 'file' THEN cortex_items.file_id END`;

/**
 * Write the items of the files and the folder datasets of a step. An item of a session at the same path becomes the item of the step, and an
 * item keeps the time of its first write. A file keeps its external ids, and a dataset has none.
 */
export function upsertStepItems(q: TransactionQuerier, owner: AnalysisOwner, items: readonly ItemOf<"step">[]): ResultAsync<Written, DbError> {
    const { kept, refused } = writablePaths(items);
    return eachPage(kept, (page) =>
        tryMutation("items.upsertStep", async () => {
            const rows = page.map((item) => ({
                ...factsRecord(item),
                ...shapeRecord(item),
                hash: item.origin.hash,
                run_id: item.origin.runId,
                step_id: item.origin.stepId,
                step_title: cleanText(item.origin.stepTitle),
                role: item.origin.role,
                artifact_type: item.origin.artifactType,
                template: item.origin.template,
                link_target: item.origin.linkTarget,
            }));
            const { rowCount } = await q.query({ text: UPSERT_STEP_ITEMS, values: [owner.analysisId, owner.projectId, JSON.stringify(rows)] });
            return rowCount ?? 0;
        }),
    ).map((counts) => ({ written: sumOf(counts), refused }));
}

/** Delete the items of a step whose path is not in `paths`. Their notes go by cascade. */
function deleteOtherStepItems(
    q: TransactionQuerier,
    owner: AnalysisOwner,
    step: { readonly runId: string; readonly stepId: string },
    paths: readonly string[],
): ResultAsync<void, DbError> {
    return tryMutation("items.deleteOtherStep", async () => {
        await q.query({
            // The list is not in pages, because each page alone would delete the rows of the other pages.
            text: `DELETE FROM cortex_items AS i
                   WHERE i.owner_id = $1 AND i.owner_kind = 'analysis' AND i.run_id = $2 AND i.step_id = $3 AND i.origin = 'step'
                     AND NOT EXISTS (SELECT FROM unnest($4::text[]) AS k(path) WHERE k.path = i.path)`,
            // A path that breaks the rule has no item, and a NUL or a lone surrogate fails the statement.
            values: [owner.analysisId, step.runId, step.stepId, paths.filter(isItemPath)],
        });
    });
}

/**
 * Make `items` the items of a step, in one transaction: write them with {@link upsertStepItems}, and delete each other
 * item of the step. A second registration of a step can give a folder another shape, thus the rows of the first one
 * stay without the delete. The caller must not register one step two times at once.
 */
export function replaceStepItems(
    pool: Connectable,
    owner: AnalysisOwner,
    step: { readonly runId: string; readonly stepId: string },
    items: readonly ItemOf<"step">[],
): ResultAsync<Written, DbError> {
    const paths = items.map((item) => item.path);
    return withTransaction(pool, "items.replaceStep", (client) =>
        upsertStepItems(client, owner, items).andThen((written) => deleteOtherStepItems(client, owner, step, paths).map(() => written)),
    );
}

/** Write the item of the synthesis of a run. A path that breaks the rule writes nothing. */
export function upsertSynthesisItem(q: Querier, owner: AnalysisOwner, item: ItemOf<"run">): ResultAsync<void, DbError> {
    if (!isItemPath(item.path)) return okAsync(undefined);
    return tryMutation("items.upsertSynthesis", async () => {
        const facts = factsRecord(item);
        await q.query({
            text: `WITH ${RECORD_OF_ANALYSIS}
                   INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, format, columns, run_id, role)
                   VALUES ('analysis', $1, $3, 'run', 'file', $4, $5, $6, $7, 'synthesis')
                   ON CONFLICT (owner_id, owner_kind, path) DO UPDATE SET
                       size_bytes = EXCLUDED.size_bytes, format = EXCLUDED.format, columns = EXCLUDED.columns, run_id = EXCLUDED.run_id,
                       stored_version = NULL, stored_index_root_id = NULL
                   WHERE cortex_items.origin = 'run'`,
            values: [owner.analysisId, owner.projectId, item.path, facts.size_bytes, facts.format, facts.columns, item.origin.runId],
        });
    });
}

/** The origins of a file that a session wrote outside a run. */
const OF_A_SESSION = "origin IN ('thread', 'analysis')";

/**
 * Write the item of a file that a session wrote. An item of a step or of a run at the same path does not change, and
 * an item keeps the time and the thread of its first write. A path that breaks the rule writes nothing.
 */
export function upsertSessionItem(q: Querier, owner: AnalysisOwner, item: ItemOf<"thread">): ResultAsync<void, DbError> {
    if (!isItemPath(item.path)) return okAsync(undefined);
    return tryMutation("items.upsertSession", async () => {
        const facts = factsRecord(item);
        await q.query({
            text: `WITH ${RECORD_OF_ANALYSIS}
                   INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, format, columns, hash, thread_id, first_thread_id)
                   VALUES ('analysis', $1, $3, 'thread', 'file', $4, $5, $6, $7, $8, $8)
                   ON CONFLICT (owner_id, owner_kind, path) DO UPDATE SET
                       origin = EXCLUDED.origin, size_bytes = EXCLUDED.size_bytes, format = EXCLUDED.format,
                       columns = EXCLUDED.columns, hash = EXCLUDED.hash, thread_id = EXCLUDED.thread_id,
                       stored_version = CASE WHEN cortex_items.hash = EXCLUDED.hash THEN cortex_items.stored_version END,
                       stored_index_root_id = CASE WHEN cortex_items.hash = EXCLUDED.hash THEN cortex_items.stored_index_root_id END
                   WHERE cortex_items.${OF_A_SESSION}`,
            values: [owner.analysisId, owner.projectId, item.path, facts.size_bytes, facts.format, facts.columns, item.origin.hash, item.origin.threadId],
        });
    });
}

/**
 * Whether the file `d` of the index root `$1` is the stored copy of the output `a`. `p` is an analysis of `$2` with its
 * folder of `$3`.
 */
const STORED_COPY = `d.owner_id = $1 AND d.owner_kind = 'index_root'
    AND a.owner_id = p.analysis_id AND a.owner_kind = 'analysis' AND a.origin <> 'listed'
    AND d.path = CASE WHEN p.folder = '' THEN a.path ELSE p.folder || '/' || a.path END
    AND a.stored_index_root_id = d.owner_id AND d.version = a.stored_version`;

/** The copy of the columns of the outputs to their stored copies. `ofOutputs` narrows the outputs that the statement reads. */
function copyColumnsText(ofOutputs: string): string {
    return `UPDATE cortex_items AS d SET columns = a.columns
            FROM unnest($2::text[], $3::text[]) AS p(analysis_id, folder), cortex_items AS a
            WHERE ${STORED_COPY} AND a.columns IS NOT NULL AND d.columns IS DISTINCT FROM a.columns ${ofOutputs}`;
}

/**
 * The copy of the keys of the stored copies to their outputs: {@link copyColumnsText} in the other direction. The later
 * answer wins: a record with a named key keeps it over the listed key, and a later run of this copy gives the listed key.
 */
function copyKeysText(ofOutputs: string): string {
    return `UPDATE cortex_items AS a SET file_id = d.file_id
            FROM unnest($2::text[], $3::text[]) AS p(analysis_id, folder), cortex_items AS d
            WHERE ${STORED_COPY} AND a.shape = 'file' AND d.shape = 'file' AND d.origin = 'listed' AND d.size_bytes = a.size_bytes
              AND d.file_id IS NOT NULL AND a.file_id IS DISTINCT FROM d.file_id ${ofOutputs}`;
}

const COPY_COLUMNS = copyColumnsText("");

const COPY_KEYS = copyKeysText("");

/**
 * Both copies for a page of records: `$4` the paths of the page, and `$5` those whose record names no key, because a
 * named key stays. The two updates share one statement, and they change different rows.
 */
const COPY_OF_RECORDS = `WITH keys AS (${copyKeysText("AND a.path = ANY($5::text[])")}) ${copyColumnsText("AND a.path = ANY($4::text[])")}`;

/**
 * Record the version, the index root, and the key of each stored copy of an analysis file, and give the count of changed
 * items.
 * Each copy is in the same index root, and `folder` is the folder of the analysis in it, `''` for the top. The size of
 * an item must match the size of its copy. A listed file of a stored copy also gets the columns of its output, and an
 * output with no named key gets the key of that file.
 *
 * The copies are a statement after the record. With a querier outside a transaction, a listing that commits at the same
 * time thus gets them from this call or from the copies of its sync.
 */
export function recordStoredFiles(
    q: Querier,
    place: { readonly analysisId: string; readonly indexRootId: string; readonly folder: string },
    files: readonly StoredFile[],
): ResultAsync<number, DbError> {
    const { kept } = writablePaths(files);
    return eachPage(kept, (page) =>
        tryMutation("items.recordStoredFiles", async () => {
            const rows = page.map(({ path, version, sizeBytes, fileKey }) => ({ path, version, size_bytes: sizeBytes, file_key: keyOrNull(fileKey) }));
            const { rowCount } = await q.query({
                // A dataset of a step has no key, because it is not one file.
                text: `UPDATE cortex_items AS i SET stored_version = r.version, stored_index_root_id = $2,
                           file_id = CASE WHEN i.shape = 'file' THEN COALESCE(r.file_key, i.file_id) END
                       FROM json_to_recordset($3::json) AS r(path text, version text, size_bytes bigint, file_key text)
                       WHERE i.owner_id = $1 AND i.owner_kind = 'analysis' AND i.path = r.path
                         AND i.origin IN ('step', 'run', 'thread', 'analysis') AND i.size_bytes = r.size_bytes
                         AND (i.stored_version IS DISTINCT FROM r.version OR i.stored_index_root_id IS DISTINCT FROM $2
                              OR (i.shape = 'file' AND r.file_key IS NOT NULL AND i.file_id IS DISTINCT FROM r.file_key))`,
                values: [place.analysisId, place.indexRootId, JSON.stringify(rows)],
            });
            await q.query({
                text: COPY_OF_RECORDS,
                values: [
                    place.indexRootId,
                    [place.analysisId],
                    [place.folder],
                    page.map((file) => file.path),
                    rows.filter((row) => row.file_key === null).map((row) => row.path),
                ],
            });
            return rowCount ?? 0;
        }),
    ).map(sumOf);
}

/** Delete the session items at a list of paths of an analysis. Their notes go by cascade. */
export function deleteSessionItems(q: Querier, analysisId: string, paths: readonly string[]): ResultAsync<void, DbError> {
    return eachPage(paths, (page) =>
        tryMutation("items.deleteSession", async () => {
            await q.query({
                text: `DELETE FROM cortex_items WHERE owner_id = $1 AND owner_kind = 'analysis' AND path = ANY($2::text[]) AND ${OF_A_SESSION}`,
                values: [analysisId, page],
            });
        }),
    ).map(() => undefined);
}

/** The next page of the listed items of an owner after the path `after`, in the byte order of the paths. */
export function readListedPage(q: Querier, owner: ItemOwner, after: string | null): ResultAsync<StoredListedItem[], DbError> {
    return tryQuery("items.readListedPage", async () => {
        const { rows } = await q.query<ShapeColumns & { path: string; version: string; size: string; file_key: string | null }>({
            text: `SELECT path, version, size_bytes AS size, shape, members, any_slice_name, file_id AS file_key FROM cortex_items
                   WHERE owner_id = $1 AND owner_kind = $2 AND origin = 'listed' AND path > $3 ORDER BY path LIMIT $4`,
            // The check of the table refuses an empty path, and `''` sorts before each other text.
            values: [ownerIdOf(owner), owner.kind, after ?? "", ITEM_PAGE_ROWS],
        });
        return rows.map((row) => ({ path: row.path, version: row.version, sizeBytes: Number(row.size), fileKey: row.file_key, ...shapeOf(row) }));
    });
}

function upsertListedText(owner: WriteOwner): string {
    const analysis = owner.kind === "analysis";
    const rows = analysis ? "$3" : "$2";
    return `${analysis ? `WITH ${RECORD_OF_ANALYSIS}` : ""}
        INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, members, any_slice_name, size_bytes, format, columns, version, modified_at, file_id)
        SELECT '${owner.kind}', $1, r.path, 'listed', r.shape, r.members, r.any_slice_name, r.size_bytes, r.format, r.columns, r.version, r.modified_at, r.file_key
        FROM json_to_recordset(${rows}::json) AS r(${PAGE_FIELDS}, shape text, members int, any_slice_name boolean, version text, modified_at timestamptz, file_key text)
        ${analysis ? "" : `WHERE ${ROOT_HELD}`}
        ORDER BY r.path COLLATE "C"
        ON CONFLICT (owner_id, owner_kind, path) DO UPDATE SET
            shape = EXCLUDED.shape, members = EXCLUDED.members, any_slice_name = EXCLUDED.any_slice_name, size_bytes = EXCLUDED.size_bytes,
            format = EXCLUDED.format, version = EXCLUDED.version, modified_at = EXCLUDED.modified_at,
            file_id = COALESCE(EXCLUDED.file_id, cortex_items.file_id),
            columns = CASE WHEN cortex_items.version IS DISTINCT FROM EXCLUDED.version THEN EXCLUDED.columns ELSE cortex_items.columns END,
            changed_at = CASE WHEN cortex_items.version IS DISTINCT FROM EXCLUDED.version THEN clock_timestamp() ELSE cortex_items.changed_at END
        WHERE cortex_items.origin = 'listed'
          AND (cortex_items.version IS DISTINCT FROM EXCLUDED.version
               OR (EXCLUDED.file_id IS NOT NULL AND cortex_items.file_id IS DISTINCT FROM EXCLUDED.file_id))`;
}

/**
 * Write the items of the files that a listing gave. Only a new item, an item with another version, and an item with
 * another key change. An item of a new version gets the facts of that version, thus the columns of the old version go,
 * and it keeps its group and its note. A new key alone changes only the key. A write of an index root with no profile row
 * fails.
 */
export function upsertListedItems(q: Querier, owner: WriteOwner, items: readonly ListedItem[]): ResultAsync<Written, DbError> {
    const { kept, refused } = writablePaths(items);
    const text = upsertListedText(owner);
    const ownerValues = owner.kind === "analysis" ? [owner.analysisId, owner.projectId] : [owner.indexRootId];
    return eachPage(kept, (page) =>
        tryMutation("items.upsertListed", async () => {
            const rows = page.map((item) => ({
                ...factsRecord(item),
                ...shapeRecord(item),
                version: item.version,
                modified_at: item.modifiedAt,
                file_key: keyOrNull(item.fileKey),
            }));
            const { rowCount } = await q.query({ text, values: [...ownerValues, JSON.stringify(rows)] });
            return rowCount ?? 0;
        }),
    ).map((counts) => ({ written: sumOf(counts), refused }));
}

/** Delete the listed items of an owner at a list of paths, and give the count. Their notes go by cascade. */
export function deleteListedItems(q: Querier, owner: ItemOwner, paths: readonly string[]): ResultAsync<number, DbError> {
    return eachPage(paths, (page) =>
        tryMutation("items.deleteListed", async () => {
            const { rowCount } = await q.query({
                text: "DELETE FROM cortex_items WHERE owner_id = $1 AND owner_kind = $2 AND path = ANY($3::text[]) AND origin = 'listed'",
                values: [ownerIdOf(owner), owner.kind, page],
            });
            return rowCount ?? 0;
        }),
    ).map(sumOf);
}

/** Write the columns that a read of a header gave, only to the item that still has the version of the read. */
export function writeItemColumns(
    q: Querier,
    owner: ItemOwner,
    columns: readonly { readonly path: string; readonly version: string; readonly columns: readonly string[] }[],
): ResultAsync<void, DbError> {
    return eachPage(columns, (page) =>
        tryMutation("items.writeColumns", async () => {
            const rows = page.map((row) => ({ path: row.path, version: row.version, columns: cleanColumns(row.columns) }));
            await q.query({
                text: `UPDATE cortex_items AS i SET columns = r.columns
                       FROM json_to_recordset($3::json) AS r(path text, version text, columns text[])
                       WHERE i.owner_id = $1 AND i.owner_kind = $2 AND i.path = r.path AND i.version = r.version
                         AND i.columns IS DISTINCT FROM r.columns`,
                values: [ownerIdOf(owner), owner.kind, JSON.stringify(rows)],
            });
        }),
    ).map(() => undefined);
}

/**
 * Copy the columns of each output to the file with the same path below the folder of the analysis, in the recorded
 * index root and at the recorded version. Give the count of rows whose columns changed.
 */
export function copyOutputColumns(
    q: Querier,
    indexRootId: string,
    places: readonly { readonly analysisId: string; readonly folder: string }[],
): ResultAsync<number, DbError> {
    return eachPage(places, (page) =>
        tryMutation("items.copyOutputColumns", async () => {
            const { rowCount } = await q.query({
                text: COPY_COLUMNS,
                values: [indexRootId, page.map((place) => place.analysisId), page.map((place) => place.folder)],
            });
            return rowCount ?? 0;
        }),
    ).map(sumOf);
}

/**
 * Give each output whose stored copy is a listed file of the index root the key of that file, and give the count of
 * changed outputs. A file with no key changes nothing.
 */
export function copyStoredKeys(
    q: Querier,
    indexRootId: string,
    places: readonly { readonly analysisId: string; readonly folder: string }[],
): ResultAsync<number, DbError> {
    return eachPage(places, (page) =>
        tryMutation("items.copyStoredKeys", async () => {
            const { rowCount } = await q.query({
                text: COPY_KEYS,
                values: [indexRootId, page.map((place) => place.analysisId), page.map((place) => place.folder)],
            });
            return rowCount ?? 0;
        }),
    ).map(sumOf);
}

/** The outputs of the analyses that have one of the keys. The order of the entries is not defined. */
export function findOutputsByKey(q: Querier, keys: readonly string[]): ResultAsync<{ analysisId: string; path: string; fileKey: string }[], DbError> {
    // A text that is no key names no item, and a NUL or a lone surrogate fails the statement.
    return eachPage([...new Set(keys.filter(isFileKey))], (page) =>
        tryQuery("items.findOutputsByKey", async () => {
            const { rows } = await q.query<{ analysis_id: string; path: string; file_id: string }>({
                text: `SELECT owner_id AS analysis_id, path, file_id FROM cortex_items
                       WHERE file_id = ANY($1::text[]) AND owner_kind = 'analysis' AND origin <> 'listed'`,
                values: [page],
            });
            return rows.map((row) => ({ analysisId: row.analysis_id, path: row.path, fileKey: row.file_id }));
        }),
    ).map((pages) => pages.flat());
}

/** The names that are an analysis with a record. */
export function knownAnalyses(q: Querier, names: readonly string[]): ResultAsync<ReadonlySet<string>, DbError> {
    return eachPage([...new Set(names)], (page) =>
        tryQuery("items.knownAnalyses", async () => {
            const { rows } = await q.query<{ analysis_id: string }>({
                text: "SELECT analysis_id FROM cortex_analysis_projects WHERE analysis_id = ANY($1::text[])",
                values: [page],
            });
            return rows.map((row) => row.analysis_id);
        }),
    ).map((pages) => new Set(pages.flat()));
}

/**
 * The hash of each file whose own item holds `version` as its stored version. A file with no such item has no entry, and
 * the order of the entries is not defined. An empty list gives `[]` and sends no statement.
 */
export function readHashesOfStored(
    q: Querier,
    files: readonly { readonly analysisId: string; readonly path: string; readonly version: string }[],
): ResultAsync<{ analysisId: string; path: string; hash: string }[], DbError> {
    // A path that breaks the rule has no item, and a NUL or a lone surrogate fails the statement.
    const asked = files.filter((file) => isItemPath(file.path));
    const unique = [...new Map(asked.map((file) => [JSON.stringify([file.analysisId, file.path, file.version]), file] as const)).values()];
    return eachPage(unique, (page) =>
        tryQuery("items.readHashesOfStored", async () => {
            const { rows } = await q.query<{ analysis_id: string; path: string; hash: string }>({
                // The join is on the whole primary key, thus each asked entry gives at most one row.
                text: `SELECT k.analysis_id, k.path, i.hash
                       FROM unnest($1::text[], $2::text[], $3::text[]) AS k(analysis_id, path, version)
                       JOIN cortex_items i
                         ON i.owner_id = k.analysis_id AND i.owner_kind = 'analysis' AND i.path = k.path
                       WHERE i.stored_version = k.version AND i.shape = 'file' AND i.hash <> ''`,
                values: [page.map((file) => file.analysisId), page.map((file) => file.path), page.map((file) => file.version)],
            });
            return rows.map((row) => ({ analysisId: row.analysis_id, path: row.path, hash: row.hash }));
        }),
    ).map((pages) => pages.flat());
}

/** An item that is a folder dataset. `otherFiles`: the owner has another item below the folder. */
export type Dataset = {
    readonly kind: FolderDatasetKind;
    readonly files: number;
    readonly sizeBytes: number;
    readonly otherFiles: boolean;
};

/**
 * Whether the owner of the item `d` has another item below the path of `d`. The paths below a folder are the key range
 * from `folder/` to `folder0`: `0` follows `/` in the collation `C`.
 */
const OTHER_FILES_SQL = `EXISTS (SELECT FROM cortex_items i
                                 WHERE i.owner_id = d.owner_id AND i.owner_kind = d.owner_kind AND i.path >= d.path || '/' AND i.path < d.path || '0')`;

/** The columns of a folder dataset in a row of a read. `pg` delivers the bigint of the size as a string. */
type DatasetRow = { shape: FolderDatasetKind; members: number; size: string; other_files: boolean };

function datasetOf(row: DatasetRow): Dataset {
    return { kind: row.shape, files: row.members, sizeBytes: Number(row.size), otherFiles: row.other_files };
}

/** The folder datasets of an owner among a list of paths, by path. A path that is no folder dataset has no entry. */
export function queryDatasets(q: Querier, owner: ItemOwner, paths: readonly string[]): ResultAsync<ReadonlyMap<string, Dataset>, DbError> {
    return eachPage(paths, (page) =>
        tryQuery("items.queryDatasets", async () => {
            const { rows } = await q.query<DatasetRow & { path: string }>({
                text: `SELECT d.path, d.shape, d.members, d.size_bytes AS size, ${OTHER_FILES_SQL} AS other_files
                       FROM cortex_items d
                       WHERE d.owner_id = $1 AND d.owner_kind = $2 AND d.path = ANY($3::text[]) AND d.shape IN ('zarr', '10x', 'dicom')`,
                values: [ownerIdOf(owner), owner.kind, page],
            });
            return rows.map((row): [string, Dataset] => [row.path, datasetOf(row)]);
        }),
    ).map((pages) => new Map(pages.flat()));
}

/** The paths of the items of each run of a list, or of one step of it. */
export function pathsOfRuns(
    q: Querier,
    analysisId: string,
    runs: readonly { readonly runId: string; readonly stepId: string | null }[],
): ResultAsync<string[], DbError> {
    return eachPage(runs, (page) =>
        tryQuery("items.pathsOfRuns", async () => {
            const { rows } = await q.query<{ path: string }>({
                text: `SELECT DISTINCT i.path
                       FROM unnest($2::text[], $3::text[]) AS r(run_id, step_id)
                       JOIN cortex_items i
                         ON i.owner_id = $1 AND i.owner_kind = 'analysis' AND i.run_id = r.run_id AND (r.step_id IS NULL OR i.step_id = r.step_id)`,
                values: [analysisId, page.map((run) => run.runId), page.map((run) => run.stepId)],
            });
            return rows.map((row) => row.path);
        }),
    ).map((pages) => [...new Set(pages.flat())]);
}

/**
 * Move an analysis to `projectId`: set the record of its project, in one statement on the key of the record. Gives
 * `true` when the project of the analysis changed or the analysis got its first record, and `false` when the record
 * names the project already. No item and no note changes, because the search finds them through the record.
 *
 * The move runs at each open of a message, and nearly each call changes nothing. Then the `NOT EXISTS` gives the
 * insert no row, and the statement reads the record and writes nothing: no lock, no transaction id, and no WAL. With
 * no guard, `ON CONFLICT DO UPDATE ... WHERE` locks the record also when its condition is false.
 */
export function setAnalysisProject(q: Querier, analysisId: string, projectId: string): ResultAsync<boolean, DbError> {
    return tryMutation("items.setAnalysisProject", async () => {
        const { rowCount } = await q.query({
            text: `INSERT INTO cortex_analysis_projects (analysis_id, project_id)
                   SELECT $1::text, $2::text
                   WHERE NOT EXISTS (SELECT FROM cortex_analysis_projects WHERE analysis_id = $1::text AND project_id = $2::text)
                   ON CONFLICT (analysis_id) DO UPDATE SET project_id = EXCLUDED.project_id
                   WHERE cortex_analysis_projects.project_id IS DISTINCT FROM EXCLUDED.project_id`,
            values: [analysisId, projectId],
        });
        return (rowCount ?? 0) > 0;
    });
}

// ── The reads of the files of an analysis ────────────────────────────

/** The items of one analysis that are artifacts. The synthesis of a run is in none of the reads below. */
const ARTIFACTS = "owner_id = $1 AND owner_kind = 'analysis' AND origin <> 'run'";

const ROLE_SQL = "CASE WHEN origin = 'listed' THEN 'input' WHEN role = 'summary' THEN 'step_summary' ELSE 'step_output' END";

const OWNER_KIND_SQL = "CASE origin WHEN 'step' THEN 'run' WHEN 'thread' THEN 'thread' ELSE 'analysis' END";

/** The order of the paths that a person reads, in the collation of the database. The key of the table has byte order. */
const BY_PATH = 'path COLLATE "default"';

export function queryUnsyncedStepArtifacts(pool: Querier, resourceId: string, runId: string, stepId: string): ResultAsync<ArtifactRow[], DbError> {
    return tryQuery("items.queryUnsyncedStepArtifacts", async () => {
        const result = await pool.query<{
            path: string;
            artifact_id: string | null;
            file_id: string | null;
            hash: string;
            size: string;
            role: ArtifactRole;
            run_id: string;
            step_id: string;
            created_at: Date;
            artifact_type: string;
        }>({
            text: `SELECT path, artifact_id, file_id, hash, size_bytes AS size, ${ROLE_SQL} AS role, run_id, step_id, created_at, artifact_type
                   FROM cortex_items
                   WHERE owner_id = $1 AND owner_kind = 'analysis' AND run_id = $2 AND step_id = $3 AND origin = 'step'
                     AND artifact_id IS NOT NULL AND file_id IS NULL
                   ORDER BY created_at, ${BY_PATH}`,
            values: [resourceId, runId, stepId],
        });
        return result.rows.map((row) =>
            ArtifactRowSchema.parse({
                resourceId,
                path: row.path,
                artifactId: row.artifact_id,
                fileId: row.file_id,
                hash: row.hash,
                // `size_bytes` is bigint, which `pg` delivers as a string.
                size: Number(row.size),
                role: row.role,
                sourceStep: row.step_id,
                sourceRun: row.run_id,
                createdAt: row.created_at.toISOString(),
                fileType: row.artifact_type,
                template: null,
            }),
        );
    });
}

/** One registered step output, as a downstream consumer needs to name it. */
export type StepArtifactRef = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    fileType: string | null;
};

/**
 * The outputs of a completed step, most consequential first. Ordered by artifact type (outputs, then figures,
 * notebooks, scripts, logs) and then by path, so a `limit` truncates the tail of the list rather than an arbitrary
 * slice of it — and so the same call replays to the same rows.
 */
export function queryStepArtifactPaths(
    pool: Querier,
    resourceId: string,
    runId: string,
    stepId: string,
    limit: number,
): ResultAsync<StepArtifactRef[], DbError> {
    return tryQuery("items.queryStepArtifactPaths", async () => {
        if (limit <= 0) return [];
        const result = await pool.query<{ path: string; artifact_type: string }>({
            text: `SELECT path, artifact_type FROM cortex_items
                   WHERE owner_id = $1 AND owner_kind = 'analysis' AND run_id = $2 AND step_id = $3 AND role = 'output'
                   ORDER BY CASE artifact_type WHEN 'output' THEN 0 WHEN 'figure' THEN 1 WHEN 'notebook' THEN 2 WHEN 'script' THEN 3 ELSE 4 END,
                            ${BY_PATH}
                   LIMIT $4`,
            values: [resourceId, runId, stepId, limit],
        });
        return result.rows.map((row) => ({ path: row.path, fileType: row.artifact_type }));
    });
}

/** One file of a step of an analysis, as a reader of the full set names it. */
export type AnalysisArtifactRef = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    hash: string;
    fileType: string | null;
};

/**
 * The files of the steps of one analysis, ordered by path so the same call gives the same rows. A dataset of a step is
 * not in the set, because a report binds a block to a file only.
 */
export function queryAnalysisArtifacts(pool: Querier, analysisId: string): ResultAsync<AnalysisArtifactRef[], DbError> {
    return tryQuery("items.queryAnalysisArtifacts", async () => {
        const result = await pool.query<{ path: string; hash: string; artifact_type: string }>({
            text: `SELECT path, hash, artifact_type FROM cortex_items
                   WHERE owner_id = $1 AND owner_kind = 'analysis' AND origin = 'step' AND shape = 'file'
                   ORDER BY ${BY_PATH}`,
            values: [analysisId],
        });
        return result.rows.map((row) => ({ path: row.path, hash: row.hash, fileType: row.artifact_type }));
    });
}

/** The sort of {@link queryArtifactPage}: `path` is path order, `recent` is the newest first write first. */
export type ArtifactPageSort = "path" | "recent";

/**
 * The extension of `path` in lower case: the text after the last dot of the file name, which is the part after the
 * last `/`. The pattern needs one character or more before that dot and one or more after it, thus a name with no dot,
 * a name whose only dot is its first character, and a name that ends with a dot give `NULL`.
 */
const EXTENSION_SQL = `lower(substring(regexp_replace(${BY_PATH}, '^.*/', '') from '^.+\\.([^.]+)$'))`;

/** The filters, the sort, and the window of {@link queryArtifactPage}. A filter that is absent selects each row. */
export type ArtifactPageQuery = {
    runId?: string;
    stepId?: string;
    fileType?: string;
    /** A part of the path, with no regard to case. Each character matches only itself. */
    q?: string;
    /** The whole path, with case. It selects the one row of that path. */
    path?: string;
    /** The role of the row. `step_output` selects the outputs of the runs and each session file. */
    role?: ArtifactRole;
    /**
     * Extensions in lower case, with no dot. A row is selected when the extension of its path is a member. A row with
     * no extension never matches, and an empty list selects each row. The read compares the members as they are.
     */
    extensions?: readonly string[];
    sort: ArtifactPageSort;
    limit: number;
    offset: number;
};

/** One file of {@link queryArtifactPage}. */
export type ArtifactPageEntry = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    /** Bytes. */
    size: number;
    fileType: string | null;
    role: ArtifactRole;
    ownerKind: ArtifactOwnerKind;
    runId: string | null;
    stepId: string | null;
    /** The thread that owns the file. `null` for each owner but a thread. */
    threadId: string | null;
    createdAt: string;
    /** The template that rendered the file: a script that `run_template` wrote. `null` for every other file. */
    template: ArtifactTemplate | null;
    /** The folder dataset that the entry is. `null` for a file, and for an `indexed` item. */
    readonly dataset: Dataset | null;
    /** The path of the target below the analysis. `null` for each file but a link of a step. */
    linkTarget: string | null;
};

/** The count of the selected rows that have one extension. */
export type ArtifactExtensionCount = {
    /** The extension in lower case with no dot, or `null` for the rows that have no extension. */
    extension: string | null;
    count: number;
};

/** One page of the files, and the count of the rows that the filters select. */
export type ArtifactPage = {
    entries: ArtifactPageEntry[];
    total: number;
    /** The selected rows by extension, in the order of the extension with `null` last. The counts sum to `total`. */
    extensionCounts: ArtifactExtensionCount[];
};

/**
 * One page of the files of an analysis, in two statements: the count of the rows that the filters select, grouped by
 * extension, and the page. The count is a separate statement because a page past the end has no row to carry it.
 * `total` is the sum of the groups. The cost grows with the items of the one analysis, because the count reads each
 * filtered row.
 */
export function queryArtifactPage(pool: Querier, analysisId: string, query: ArtifactPageQuery): ResultAsync<ArtifactPage, DbError> {
    return tryQuery("items.queryArtifactPage", async () => {
        const values: unknown[] = [analysisId];
        const conditions = [ARTIFACTS];
        const bind = (value: unknown): string => {
            values.push(value);
            return `$${values.length}`;
        };
        if (query.runId !== undefined) conditions.push(`run_id = ${bind(query.runId)}`);
        if (query.stepId !== undefined) conditions.push(`step_id = ${bind(query.stepId)}`);
        if (query.fileType !== undefined) conditions.push(`artifact_type = ${bind(query.fileType)}`);
        // `LIKE` would turn `%` and `_` of the input into wildcards.
        if (query.q !== undefined) conditions.push(`strpos(lower(${BY_PATH}), lower(${bind(query.q)}::text)) > 0`);
        if (query.path !== undefined) conditions.push(`path = ${bind(query.path)}`);
        if (query.role !== undefined) conditions.push(`${ROLE_SQL} = ${bind(query.role)}`);
        if (query.extensions !== undefined && query.extensions.length > 0) {
            conditions.push(`${EXTENSION_SQL} = ANY(${bind([...query.extensions])}::text[])`);
        }
        const where = conditions.join(" AND ");

        const countResult = await pool.query<{ extension: string | null; n: number }>({
            text: `SELECT ${EXTENSION_SQL} AS extension, COUNT(*)::int AS n FROM cortex_items WHERE ${where} GROUP BY 1 ORDER BY 1 ASC NULLS LAST`,
            values,
        });
        const extensionCounts = countResult.rows.map((r) => ({ extension: r.extension ?? null, count: r.n }));
        // `path` is unique in one analysis, thus it breaks each tie and two pages never overlap.
        const order = query.sort === "recent" ? `created_at DESC, ${BY_PATH}` : BY_PATH;
        const rowsResult = await pool.query<
            {
                path: string;
                artifact_type: string | null;
                role: ArtifactRole;
                run_id: string | null;
                step_id: string | null;
                owner_kind: ArtifactOwnerKind;
                thread_id: string | null;
                created_at: Date;
                template: unknown;
                link_target: string | null;
            } & (DatasetRow | { shape: "file" | "indexed"; size: string; other_files: null })
        >({
            text: `SELECT path, size_bytes AS size, artifact_type, ${ROLE_SQL} AS role, ${OWNER_KIND_SQL} AS owner_kind, run_id, step_id,
                          thread_id, created_at, template, link_target, shape, members,
                          CASE WHEN shape IN ('zarr', '10x', 'dicom') THEN ${OTHER_FILES_SQL} END AS other_files
                   FROM cortex_items AS d WHERE ${where}
                   ORDER BY ${order}
                   LIMIT ${bind(query.limit)} OFFSET ${bind(query.offset)}`,
            values,
        });
        return {
            entries: rowsResult.rows.map((r) => ({
                path: r.path,
                size: Number(r.size),
                fileType: r.artifact_type,
                role: r.role,
                ownerKind: r.owner_kind,
                runId: r.run_id,
                stepId: r.step_id,
                threadId: r.thread_id,
                createdAt: r.created_at.toISOString(),
                // A row that no schema of a template admits is a file with no template, as `queryStepTemplateArtifacts` reads it.
                template: ArtifactTemplateSchema.safeParse(r.template).data ?? null,
                dataset: r.other_files === null ? null : datasetOf(r),
                linkTarget: r.link_target,
            })),
            total: extensionCounts.reduce((sum, e) => sum + e.count, 0),
            extensionCounts,
        };
    });
}

/** The run and the step that wrote one path. Both are `null` for a file that no step wrote. */
export type ArtifactOrigin = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    runId: string | null;
    stepId: string | null;
};

/**
 * The run and the step of each path of a list that has a file of the analysis. A path below a folder dataset of a step
 * gives those of the dataset only when it is a member of the dataset. A path with none has no entry, and the order of
 * the entries is not defined. An empty list gives `[]` and sends no statement.
 */
export function queryArtifactOrigins(pool: Querier, analysisId: string, paths: readonly string[]): ResultAsync<ArtifactOrigin[], DbError> {
    return eachPage([...new Set(paths)], (page) =>
        tryQuery("items.queryArtifactOrigins", async () => {
            const result = await pool.query<{
                path: string;
                item: string;
                shape: "file" | DatasetKind;
                any_slice_name: boolean;
                run_id: string | null;
                step_id: string | null;
            }>({
                // The folders of a dataset are the prefixes of the path. The array of them is the key of the index scan.
                text: `SELECT k.path, i.path AS item, i.shape, i.any_slice_name, i.run_id, i.step_id
                       FROM unnest($2::text[]) AS k(path)
                       CROSS JOIN LATERAL (SELECT string_to_array(k.path, '/') AS parts) AS s
                       CROSS JOIN LATERAL (
                           SELECT path, shape, any_slice_name, run_id, step_id FROM cortex_items
                           WHERE ${ARTIFACTS}
                             AND path = ANY(ARRAY(SELECT array_to_string(s.parts[1:n], '/') FROM generate_series(1, cardinality(s.parts)) AS n))
                             AND (path = k.path OR (origin = 'step' AND shape IN ('zarr', '10x', 'dicom')))
                           ORDER BY length(path) DESC LIMIT 1
                       ) AS i`,
                values: [analysisId, page],
            });
            return result.rows.filter(namesFile).map((r) => ({ path: r.path, runId: r.run_id, stepId: r.step_id }));
        }),
    ).map((pages) => pages.flat());
}

/** The count of the step outputs of one run. */
export type RunArtifactCount = {
    runId: string;
    count: number;
};

/**
 * The count of the step outputs of each run of a list. A run with none has no entry, and a caller reads it as 0. The
 * run-completed card and a list of runs use this one rule.
 */
export function countArtifactsByRuns(pool: Querier, analysisId: string, runIds: readonly string[]): ResultAsync<RunArtifactCount[], DbError> {
    return eachPage(runIds, (page) =>
        tryQuery("items.countArtifactsByRuns", async () => {
            const result = await pool.query<{ run_id: string; n: number }>({
                text: `SELECT run_id, COUNT(*)::int AS n FROM cortex_items
                       WHERE owner_id = $1 AND owner_kind = 'analysis' AND run_id = ANY($2::text[]) AND role = 'output'
                       GROUP BY run_id`,
                values: [analysisId, page],
            });
            return result.rows.map((r) => ({ runId: r.run_id, count: r.n }));
        }),
    ).map((pages) => pages.flat());
}

/** Write the external id of each file of a list that has an item of a file. The last entry of a path wins. */
export function setArtifactIds(
    pool: Querier,
    analysisId: string,
    ids: readonly { readonly path: string; readonly artifactId: string }[],
): ResultAsync<void, DbError> {
    // One statement can change a row only once.
    const lastOfPath = [...new Map(ids.map((id) => [id.path, id] as const)).values()];
    return eachPage(lastOfPath, (page) =>
        tryMutation("items.setArtifactIds", async () => {
            await pool.query({
                text: `UPDATE cortex_items AS i SET artifact_id = c.artifact_id
                       FROM unnest($2::text[], $3::text[]) AS c(path, artifact_id)
                       WHERE i.owner_id = $1 AND i.owner_kind = 'analysis' AND i.path = c.path AND i.origin IN ('step', 'thread', 'analysis')
                         AND i.shape = 'file'`,
                values: [analysisId, page.map((id) => id.path), page.map((id) => id.artifactId)],
            });
        }),
    ).map(() => undefined);
}

/** A querier with untyped rows: the pool of a tool that reads its rows by name. */
type RowQuerier = { query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

/** The summary of each step of a run, by step id. A step with no summary has no entry. */
export function queryStepSummaryPaths(pool: RowQuerier, resourceId: string, runId: string): ResultAsync<Map<string, string>, DbError> {
    return tryQuery("items.queryStepSummaryPaths", async () => {
        const result = await pool.query({
            text: `SELECT step_id, path FROM cortex_items WHERE owner_id = $1 AND owner_kind = 'analysis' AND run_id = $2 AND role = 'summary'`,
            values: [resourceId, runId],
        });
        return new Map(
            result.rows.flatMap((row) => (typeof row.step_id === "string" && typeof row.path === "string" ? [[row.step_id, row.path] as const] : [])),
        );
    });
}

/** One script of a step that a template rendered, with the template. */
export type StepTemplateArtifact = {
    /** Workspace-root-relative path of the script. */
    readonly path: string;
    readonly template: ArtifactTemplate;
};

/** The scripts of a step that `run_template` wrote, in path order. A row whose template does not parse is left out. */
export function queryStepTemplateArtifacts(pool: Querier, resourceId: string, runId: string, stepId: string): ResultAsync<StepTemplateArtifact[], DbError> {
    return tryQuery("items.queryStepTemplateArtifacts", async () => {
        const result = await pool.query<{ path: string; template: unknown }>({
            text: `SELECT path, template FROM cortex_items
                   WHERE owner_id = $1 AND owner_kind = 'analysis' AND run_id = $2 AND step_id = $3 AND template IS NOT NULL
                   ORDER BY ${BY_PATH}`,
            values: [resourceId, runId, stepId],
        });
        return result.rows.flatMap((row) => {
            const template = ArtifactTemplateSchema.safeParse(row.template);
            return template.success ? [{ path: row.path, template: template.data }] : [];
        });
    });
}
