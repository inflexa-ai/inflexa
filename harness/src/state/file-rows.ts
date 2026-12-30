/**
 * What the listed files (`cortex_listed_files`) and the outputs (`cortex_outputs`) share: the facts and the shape of a
 * file, the rules of a path and of a key, and the pages of a write or a read of a set. Each write and read of a set goes
 * in pages of at most {@link ITEM_PAGE_ROWS} rows.
 */

import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import type { FolderShape } from "../input-scan/datasets.js";
import type { DbError } from "../lib/db-result.js";
import { cleanFreeText } from "../lib/text.js";

/** Who holds a set of files or of group notes: an analysis, or the profile of an index root. */
export type ItemOwner = { readonly kind: "analysis"; readonly analysisId: string } | { readonly kind: "index_root"; readonly indexRootId: string };

/** The owner of a write of an analysis. The project is that of the scope of the writer. */
export type AnalysisOwner = { readonly kind: "analysis"; readonly analysisId: string; readonly projectId: string };

export type WriteOwner = AnalysisOwner | { readonly kind: "index_root"; readonly indexRootId: string };

export type DatasetKind = "zarr" | "10x" | "indexed" | "dicom";

/** Whether a row of the shape stands for a file at its path. The path of a folder dataset is a folder. */
export const IS_FILE_SHAPE: Readonly<Record<"file" | DatasetKind, boolean>> = { file: true, indexed: true, zarr: false, "10x": false, dicom: false };

export type ItemShape = { readonly kind: "file" } | ({ readonly kind: "dataset"; readonly members: number } & (FolderShape | { readonly dataset: "indexed" }));

/** `null` columns: nobody read the header. */
export type ItemFacts = {
    readonly path: string;
    readonly sizeBytes: number;
    readonly format: string | null;
    readonly columns: readonly string[] | null;
};

/** The rows that a write wrote, and the rows that it skipped. */
export type Written = { readonly written: number; readonly refused: number };

export const ITEM_PAGE_ROWS = 1000;

/** The most bytes of a path, below the limit of a B-tree entry of the key. */
export const PATH_MAX_BYTES = 1024;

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

/** The key, or `null` for a text that can be no key. */
export function keyOrNull(key: string | null): string | null {
    return key !== null && isFileKey(key) ? key : null;
}

export function pagesOf<T>(items: readonly T[]): T[][] {
    const pages: T[][] = [];
    for (let start = 0; start < items.length; start += ITEM_PAGE_ROWS) pages.push(items.slice(start, start + ITEM_PAGE_ROWS));
    return pages;
}

/**
 * Run `run` for each page of `items` in order, stop at the first error, and give the answers in that order. After an abort
 * no further page starts, and `until.op` fails with the reason of the abort. The page that runs goes on to its end.
 */
export function eachPage<T, R>(
    items: readonly T[],
    run: (page: T[]) => ResultAsync<R, DbError>,
    until?: { readonly op: string; readonly signal: AbortSignal | undefined },
): ResultAsync<R[], DbError> {
    return pagesOf(items).reduce<ResultAsync<R[], DbError>>(
        (done, page) =>
            done.andThen((all) =>
                until?.signal?.aborted === true
                    ? errAsync<R[], DbError>({ type: "query_failed", op: until.op, cause: until.signal.reason })
                    : run(page).map((one) => [...all, one]),
            ),
        okAsync([]),
    );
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
export function writablePaths<T extends { readonly path: string }>(rows: readonly T[]): { readonly kept: T[]; readonly refused: number } {
    const accepted = rows.filter((row) => isItemPath(row.path));
    return { kept: [...new Map(accepted.map((row) => [row.path, row] as const)).values()], refused: rows.length - accepted.length };
}

/** The columns of the facts in a `json_to_recordset` of a page. */
export const PAGE_FIELDS = "path text, size_bytes bigint, format text, columns text[]";

export function factsRecord(item: ItemFacts): Record<string, unknown> {
    return {
        path: item.path,
        size_bytes: item.sizeBytes,
        format: item.format === null ? null : cleanText(item.format),
        columns: cleanColumns(item.columns),
    };
}

export type ShapeRecord = { readonly shape: "file" | DatasetKind; readonly members: number | null; readonly any_slice_name: boolean };

export function shapeRecord(item: ItemShape): ShapeRecord {
    if (item.kind === "file") return { shape: "file", members: null, any_slice_name: false };
    return { shape: item.dataset, members: item.members, any_slice_name: item.dataset === "dicom" && item.anySliceName };
}

/** The checks of the table give `members` to each shape but a file, and permit `any_slice_name` only for `dicom`. */
export type ShapeColumns =
    | { shape: "file"; members: null; any_slice_name: false }
    | { shape: Exclude<DatasetKind, "dicom">; members: number; any_slice_name: false }
    | { shape: "dicom"; members: number; any_slice_name: boolean };

export function shapeOf(row: ShapeColumns): ItemShape {
    if (row.shape === "file") return { kind: "file" };
    if (row.shape === "dicom") return { kind: "dataset", dataset: row.shape, members: row.members, anySliceName: row.any_slice_name };
    return { kind: "dataset", dataset: row.shape, members: row.members };
}

/**
 * Whether `path` is in no folder of `folders`, a `text[]`. A path is in a folder when it is the folder, for a dataset,
 * or is below it. The test looks up each leading part of the path in the array, and PostgreSQL hashes the array of a
 * custom plan, thus the cost for one path does not grow with the count of the folders.
 */
export function outsideFoldersSql(path: string, folders: string): string {
    return `NOT EXISTS (
        SELECT FROM string_to_array(${path}, '/') AS of_path(parts), generate_series(1, cardinality(of_path.parts)) AS upto(depth)
        WHERE array_to_string(of_path.parts[1:upto.depth], '/') = ANY(${folders}::text[]))`;
}
