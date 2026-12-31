/**
 * The production realization of the reference resolver. It reads the pinned artifact through `ReadAccess`, and it
 * gives the value that the belief points at.
 *
 * The realization holds three layers. Layer one is identity: membership through `snapshotEntry`, and a
 * compare of the hash of its bytes. A hash mismatch fails before any parse. Layer two is
 * the host fast path: an in-process parse of a CSV, a TSV, a JSON, or a parquet file at or under the cap.
 * Layer three is the fall-through: an over-cap file or a host parse fault fails as `extraction-unavailable`.
 * On any doubt the read falls through, thus the host parser never gives a partial or guessed answer. An
 * extension that names no tabular format refuses the same way.
 *
 * A read of the bytes is the expensive part, thus an optional `ArtifactReadCache` outlives one resolver. It
 * holds the hash and the parsed rows against the version of the file. Two tool calls of one analysis
 * share one cache.
 *
 * The realization calls the shared assert functions in `assert-rules.ts` and the shared reference reads in
 * `reference-read.ts`, as the fixture realization does. Thus one semantics exists, and the fixture stays
 * the executable specification of the value tier. The two realizations are substitutable behind the seam.
 */

import { err, ok, type Result } from "neverthrow";
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { parquetMetadataAsync, parquetRead, parquetReadObjects, parquetSchema, type AsyncBuffer, type FileMetaData } from "hyparquet";
import { DEFAULT_PARSERS } from "hyparquet/src/convert.js";
import { z } from "zod";

import type { ArtifactFileReference, ArtifactTableReference, ArtifactValueReference, Reference, UnresolvedReference } from "../contracts/report-reference.js";
import { tableStart } from "../input-scan/delimited-table.js";
import { delimitedRecords } from "../lib/delimited.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { ownBuffer, withDecodeSlot } from "../lib/host-workers.js";
import { parseJsonAs } from "../lib/parse-json.js";
import { presentAt } from "../lib/present.js";
import type { AgentSession } from "../auth/types.js";
import { workspaceReadOf } from "../provenance/workspace-reads.js";
import type { FindOutcome, OpenFile, ReadableFile, ReadAccess } from "../workspace/read-access.js";
import { checkValueAssertion } from "./assert-rules.js";
import { PARQUET_COMPRESSORS } from "./parquet-compressors.js";
import { parquetFooterFits } from "./parquet-footer.js";
import { fail, readArtifactTable, resolveCitation, resolveDerivation, selectRow } from "./reference-read.js";
import {
    fileTypeHoldsNoCell,
    snapshotEntry,
    type ReferenceResolver,
    type ReportResolverScope,
    type ReportSnapshot,
    type ResolvedValue,
} from "./reference-resolver.js";

/** One artifact row, as plain cells. A text-backed format holds a numeric column as a string. */
export type Row = Record<string, string | number>;

/**
 * The default cap on the file size that the host fast path reads. A larger file takes the fall-through.
 * The cap gates the cell extraction only. The identity compare streams the hash at every size.
 */
const DEFAULT_CAP_BYTES = 16 * 1024 * 1024;

/**
 * The most cells that the host fast path decodes for one table. A larger table takes the fall-through. The resolver
 * keeps the rows on the host, thus the budget bounds the memory of each read and of each cache entry.
 */
const HOST_CELL_BUDGET = 1_000_000;

/**
 * The cap on how many artifacts the prepare batch reads at the same time. A large report holds hundreds
 * of references, thus an unbounded fan-out would open one read for each artifact at the same moment.
 */
const PREPARE_CONCURRENCY = 8;

/**
 * The facts of one artifact that outlive one resolver.
 *
 * `version` states the bytes that the pass read. A later pass compares the version of the file that it found
 * against it before it trusts anything here, thus a file that changed is read again. `rows` is present only for a clean read, because a read fault is transient and it must not
 * stick to the analysis.
 */
export type ArtifactRead = {
    readonly version: string;
    readonly hash: string;
    readonly rows?: Array<Record<string, string | number>>;
};

/**
 * The read cache of one analysis. It holds what a read of the bytes costs: the hash, and the parsed
 * rows. Two resolvers of one analysis share one cache, thus a preview and the record that follows it hash and
 * parse one unchanged file one time.
 *
 * The cache holds no authorization and no session value.
 */
export type ArtifactReadCache = {
    get(canonicalPath: string): ArtifactRead | undefined;
    set(canonicalPath: string, read: ArtifactRead): void;
};

/** The read cache that the host process holds, with one view for each analysis. */
export type ArtifactReadStore = {
    forAnalysis(analysisId: string): ArtifactReadCache;
};

/** The entries that the read store holds across each analysis, and the cells of the rows that they hold together. */
const READ_STORE_ENTRY_LIMIT = 128;
const READ_STORE_CELL_LIMIT = 2_000_000;

/** The cells of the rows of one read: the cells that each row holds. */
function cellsOf(read: ArtifactRead): number {
    let cells = 0;
    for (const row of read.rows ?? []) cells += Object.keys(row).length;
    return cells;
}

/**
 * Make the read store of the report path. One host process serves many analyses, thus the store holds one cache
 * across them, and it drops the least recently used entry while the entries pass {@link READ_STORE_ENTRY_LIMIT} or
 * the cells of the held rows pass {@link READ_STORE_CELL_LIMIT}. A dropped entry costs one read again, and it is
 * never wrong.
 *
 * A `Map` keeps its insertion order. Thus a read that deletes the key and sets it again moves the key to the end,
 * and the first key of the map is always the oldest use.
 */
export function createArtifactReadStore(): ArtifactReadStore {
    const entries = new Map<string, { read: ArtifactRead; cells: number }>();
    let heldCells = 0;
    const drop = (key: string): void => {
        const held = entries.get(key);
        if (held === undefined) return;
        heldCells -= held.cells;
        entries.delete(key);
    };
    return {
        forAnalysis(analysisId) {
            const keyOf = (canonicalPath: string): string => `${analysisId}\u0000${canonicalPath}`;
            return {
                get(canonicalPath) {
                    const key = keyOf(canonicalPath);
                    const held = entries.get(key);
                    if (held === undefined) return undefined;
                    entries.delete(key);
                    entries.set(key, held);
                    return held.read;
                },
                set(canonicalPath, read) {
                    const key = keyOf(canonicalPath);
                    drop(key);
                    const cells = cellsOf(read);
                    entries.set(key, { read, cells });
                    heldCells += cells;
                    for (const oldest of entries.keys()) {
                        if (entries.size <= READ_STORE_ENTRY_LIMIT && heldCells <= READ_STORE_CELL_LIMIT) break;
                        if (oldest === key) continue;
                        drop(oldest);
                    }
                },
            };
        },
    };
}

/**
 * The construction deps of the production resolver.
 *
 * An agent authors a report reference, thus each path is untrusted, and `readAccess` decides it for `session`. `cap`
 * gates the cell read, and it defaults to 16 MiB. `readCache` is optional, thus a resolver with no cache reads every
 * artifact itself and its reads die with it.
 */
export type ProductionResolverDeps = {
    readonly readAccess: ReadAccess;
    readonly session: AgentSession;
    readonly onRead: ReportResolverScope["onRead"];
    readonly cap?: number;
    readonly readCache?: ArtifactReadCache;
};

/** The tabular formats that the host fast path reads. Another extension names no format at all. */
export type TabularFormat = "csv" | "tsv" | "json" | "parquet";

/** The identity of one artifact, computed one time for each path. */
type Identity = { kind: "missing" } | { kind: "unreadable"; detail: string } | { kind: "ready"; hash: string; fileType?: string | null; file: ReadableFile };

/** The identity of an artifact that is present, contained, and readable. */
type ReadyIdentity = Extract<Identity, { kind: "ready" }>;

/** The cells of one artifact, computed one time for each path that a reference reads. */
type Cells = { kind: "rows"; rows: Row[] } | { kind: "unavailable"; detail: string } | { kind: "unreadable"; detail: string };

/** The host read outcome. A fall-through carries the reason that the host read stopped. */
type HostRead = { kind: "rows"; rows: Row[] } | { kind: "fall-through"; detail: string } | { kind: "unsupported-format"; detail: string };

/** The cells of a fall-through. No reader outside the host exists, thus the reference fails as `extraction-unavailable`. */
function fallThroughCells(path: string, hostDetail: string): Cells {
    return { kind: "unavailable", detail: `the host read of the file at ${path} stopped because ${hostDetail}, and no other reader exists` };
}

/**
 * Map a file extension to the format that the host arm reads. An unknown extension gives back `undefined`.
 *
 * This is the one format decision of the report path.
 */
export function detectFormat(path: string): TabularFormat | undefined {
    switch (extname(path).toLowerCase()) {
        case ".csv":
            return "csv";
        case ".tsv":
        case ".maf":
            return "tsv";
        case ".json":
            return "json";
        case ".parquet":
            return "parquet";
        default:
            return undefined;
    }
}

/**
 * Read one value as a cell, or drop it.
 *
 * A parquet integer column decodes as a `bigint`, thus the coercion narrows it to a number. A `null` or an
 * absent value is not a cell, thus it drops and the row omits the key. The fixture row omits an empty cell
 * the same way. An object or an array is structural doubt, thus it drops too and the format falls through
 * where the caller detects the loss.
 *
 * A non-finite number is not a cell either. A parquet float column holds a `NaN` or an `Infinity`, thus the
 * coercion drops it and the row omits the key.
 */
export function coerceCell(value: unknown): string | number | undefined {
    if (value === null || value === undefined) {
        return undefined;
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "bigint") {
        const narrowed = Number(value);
        return Number.isFinite(narrowed) ? narrowed : undefined;
    }
    if (typeof value === "boolean") {
        return String(value);
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    return undefined;
}

/**
 * A cell of a text table as a number, when the text is a plain decimal number. A text with a leading zero, such
 * as an identifier `007`, stays text, because a number loses its zeros.
 */
export function numericCell(text: string): string | number {
    if (text.length === 0 || text !== text.trim()) return text;
    const value = Number(text);
    if (!Number.isFinite(value)) return text;
    const digits = text.startsWith("-") ? text.slice(1) : text;
    if (digits.length > 1 && digits.startsWith("0") && digits[1] !== ".") return text;
    if (digits.includes("x") || digits.includes("X") || digits.includes("o") || digits.includes("b")) return text;
    return value;
}

/**
 * What a decode keeps: the named columns, or each column; the rows from `offset`, up to `limit` rows; and at most
 * `cellBudget` cells, a cell being one value of one kept row and one kept column. `numericText` reads a plain decimal
 * text cell as a number ({@link numericCell}). `cutAtBudget` keeps the first rows of the range that fit the budget,
 * and no option refuses a read over the budget. `storedTextsOf` asks for the texts of one kept column of a parquet file.
 */
export type TableDecodeOptions = {
    readonly columns?: readonly string[];
    readonly offset?: number;
    readonly limit?: number;
    readonly cellBudget: number;
    readonly numericText: boolean;
    readonly cutAtBudget?: boolean;
    readonly storedTextsOf?: string;
};

/**
 * The outcome of one decode. `totalRows` counts the rows of the whole table. A read over the budget keeps no row,
 * and it gives the cells that it would have given. `cut` says that the rows stop at the budget, before the end of
 * the range. `storedTexts` holds each distinct text of the asked column in the order in which the file stores them. A
 * column of categories stores all of them first, also one with no row, and another column gives the first appearance.
 */
export type TableDecode =
    | {
          readonly kind: "rows";
          readonly columns: string[];
          readonly rows: Row[];
          readonly totalRows: number;
          readonly cut: boolean;
          readonly storedTexts?: readonly string[];
      }
    | { readonly kind: "unparsable" }
    | { readonly kind: "missing_columns"; readonly missing: string[]; readonly columns: string[] }
    | { readonly kind: "over_budget"; readonly cells: number; readonly budget: number; readonly columns: string[]; readonly totalRows: number };

/** The kept columns of a table, or the named columns that it does not hold. */
function keptColumns(header: readonly string[], options: TableDecodeOptions): { kept: string[] } | { missing: string[] } {
    if (options.columns === undefined) return { kept: [...header] };
    const missing = options.columns.filter((column) => !header.includes(column));
    return missing.length > 0 ? { missing } : { kept: [...options.columns] };
}

/** The first row and the end of the range of rows that a decode keeps, in a table of `total` rows. */
function rowRange(total: number, options: TableDecodeOptions): { start: number; end: number } {
    const start = Math.min(options.offset ?? 0, total);
    return { start, end: options.limit === undefined ? total : Math.min(total, start + options.limit) };
}

/** Reads one value of a file as a cell. `undefined` is no cell. */
type ReadCell = (value: unknown) => string | number | undefined;

/**
 * Keep the cells of one row: the kept columns, each value read as a cell. The row is the object that the reader made, thus
 * the decode makes no second set of rows. A cell with no value leaves the row.
 */
function keepCells(row: Record<string, unknown>, kept: readonly string[], numericText: boolean, readCell: ReadCell): Row {
    const out: Row = {};
    for (const column of kept) {
        const cell = readCell(Object.hasOwn(row, column) ? row[column] : undefined);
        if (cell !== undefined) setCell(out, column, numericText && typeof cell === "string" ? numericCell(cell) : cell);
    }
    return out;
}

/** Set one cell of a row. A column named `__proto__` takes a definition, because an assignment sets the prototype. */
function setCell(row: Row, column: string, value: string | number): void {
    if (column === "__proto__") Object.defineProperty(row, column, { value, enumerable: true, writable: true, configurable: true });
    else row[column] = value;
}

/**
 * Decode a delimited file. The format has no index, thus the walk counts each record. It keeps the records of the
 * range until the cells pass the budget, and then it keeps no more record and counts on: a cut keeps the records
 * before, and a refusal drops them and gives the exact cells. The walk holds no more than the budget.
 */
function decodeDelimited(text: string, delimiter: string, options: TableDecodeOptions): TableDecode {
    const records = delimitedRecords(text.slice(tableStart(text, delimiter).header), delimiter);
    const first = records.next();
    if (first.done === true) return { kind: "rows", columns: [], rows: [], totalRows: 0, cut: false };
    const header = first.value;
    if (header === undefined || new Set(header).size !== header.length) return { kind: "unparsable" };
    const columns = keptColumns(header, options);
    if ("missing" in columns) return { kind: "missing_columns", missing: columns.missing, columns: header };
    const { kept } = columns;
    const indexes = kept.map((column) => header.indexOf(column));
    const start = options.offset ?? 0;
    const end = options.limit === undefined ? Number.POSITIVE_INFINITY : start + options.limit;
    const rows: Row[] = [];
    let total = 0;
    let overBudget = false;
    let cut = false;
    for (const fields of records) {
        if (fields === undefined) return { kind: "unparsable" };
        // A blank line parses as one empty field, thus the walk drops it and reads no dialect into it. A
        // record with more than one field, or one non-empty field, still obeys the count check, thus a
        // genuinely ragged record falls through.
        if (fields.length === 1 && fields[0] === "") continue;
        if (fields.length !== header.length) return { kind: "unparsable" };
        const index = total++;
        if (overBudget || cut || index < start || index >= end) continue;
        // A row with no column still makes one object, thus it counts as one cell.
        if ((rows.length + 1) * Math.max(kept.length, 1) > options.cellBudget) {
            if (options.cutAtBudget === true) {
                cut = true;
                continue;
            }
            overBudget = true;
            rows.length = 0;
            continue;
        }
        const row: Row = {};
        for (const [k, column] of kept.entries()) {
            const value = fields[indexes[k] ?? -1];
            if (value !== undefined) setCell(row, column, options.numericText ? numericCell(value) : value);
        }
        rows.push(row);
    }
    if (overBudget) {
        const range = rowRange(total, options);
        return {
            kind: "over_budget",
            cells: (range.end - range.start) * Math.max(kept.length, 1),
            budget: options.cellBudget,
            columns: header,
            totalRows: total,
        };
    }
    return { kind: "rows", columns: kept, rows, totalRows: total, cut };
}

/**
 * Parse a delimited file into rows. The first record below the comments is the header. A ragged record and a repeated header
 * name are structural doubt, thus each gives back `undefined` and the file falls through.
 */
export function parseDelimited(text: string, delimiter: string): Row[] | undefined {
    const decoded = decodeDelimited(text, delimiter, { cellBudget: Number.POSITIVE_INFINITY, numericText: false });
    return decoded.kind === "rows" ? decoded.rows : undefined;
}

/** A row of a JSON table: a flat object of the cells that {@link isJsonTableCell} admits. */
type JsonTableRow = Record<string, string | number | boolean | null>;

/** A cell of a JSON table: the scalars JSON carries. A non-finite number stays a cell — `JSON.parse`
 * reads an over-large literal as Infinity, and the reader of the cells decides about it. A nested value is structural doubt. */
function isJsonTableCell(cell: unknown): boolean {
    return cell === null || typeof cell === "number" || typeof cell === "string" || typeof cell === "boolean";
}

/** Whether `row` is a flat object of JSON cells. The check reads the row in place and makes no copy and no list. */
function isJsonTableRow(row: unknown): boolean {
    if (row === null || row === undefined || Array.isArray(row) || Object.prototype.toString.call(row) !== "[object Object]") return false;
    for (const key in row) if (Object.hasOwn(row, key) && !isJsonTableCell(Reflect.get(row, key))) return false;
    return true;
}

/**
 * A JSON table, kept as it parsed. A schema of each row would copy each row, and a table of many small rows would then
 * need twice its memory, thus one check walks the rows in place.
 */
const JsonTableSchema = z.custom<JsonTableRow[]>((rows) => Array.isArray(rows) && rows.every(isJsonTableRow));

/**
 * Decode a JSON file. The strict shape is an array of flat objects with scalar cells. A parse fault, a top-level
 * value that is not an array, and a nested cell are structural doubt. The header is each key in the order of its
 * first row.
 */
function decodeJsonTable(text: string, options: TableDecodeOptions, readCell: ReadCell): TableDecode {
    let table: JsonTableRow[];
    try {
        table = parseJsonAs(text, JsonTableSchema);
    } catch {
        return { kind: "unparsable" };
    }
    const keys = new Set<string>();
    for (const row of table) for (const key in row) if (Object.hasOwn(row, key)) keys.add(key);
    const header = [...keys];
    const columns = keptColumns(header, options);
    if ("missing" in columns) return { kind: "missing_columns", missing: columns.missing, columns: header };
    const range = rowRange(table.length, options);
    // A row with no column still makes one object, thus it counts as one cell.
    const cells = (range.end - range.start) * Math.max(columns.kept.length, 1);
    const cut = cells > options.cellBudget && options.cutAtBudget === true;
    if (cells > options.cellBudget && !cut) return { kind: "over_budget", cells, budget: options.cellBudget, columns: header, totalRows: table.length };
    const end = cut ? range.start + Math.floor(options.cellBudget / Math.max(columns.kept.length, 1)) : range.end;
    const rows = table.slice(range.start, end).map((row) => keepCells(row, columns.kept, options.numericText, readCell));
    return { kind: "rows", columns: columns.kept, rows, totalRows: table.length, cut };
}

/**
 * Wrap in-memory bytes as an `AsyncBuffer`, thus the parquet reader reads from memory and opens no file. Each slice
 * copies only the range that the reader asks for.
 */
function toAsyncBuffer(bytes: Uint8Array): AsyncBuffer {
    // A plain view, because `Buffer#slice` gives a view of the whole buffer and `Uint8Array#slice` a copy of the range.
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { byteLength: view.byteLength, slice: (start: number, end?: number) => view.slice(start, end ?? view.byteLength).buffer };
}

/**
 * Decode a parquet file with the pure-JavaScript reader, thus no native library enters the package. The metadata
 * gives the row count and the columns before any page is decoded, thus a read over the budget decodes nothing. The
 * reader decodes only the kept columns and the rows of the range. A reader fault is structural doubt.
 */
async function decodeParquet(bytes: Uint8Array, options: TableDecodeOptions, readCell: ReadCell): Promise<TableDecode> {
    if (!parquetFooterFits(bytes)) return { kind: "unparsable" };
    const file = toAsyncBuffer(bytes);
    try {
        const metadata = await parquetMetadataAsync(file);
        const header = parquetSchema(metadata).children.map((child) => child.element.name);
        const totalRows = Number(metadata.num_rows);
        const columns = keptColumns(header, options);
        if ("missing" in columns) return { kind: "missing_columns", missing: columns.missing, columns: header };
        const { storedTextsOf } = options;
        // The budget counts the kept columns only.
        if (storedTextsOf !== undefined && !columns.kept.includes(storedTextsOf)) return { kind: "missing_columns", missing: [storedTextsOf], columns: header };
        const range = rowRange(totalRows, options);
        const cells = (range.end - range.start) * columns.kept.length;
        const cut = cells > options.cellBudget && options.cutAtBudget === true;
        if (cells > options.cellBudget && !cut) return { kind: "over_budget", cells, budget: options.cellBudget, columns: header, totalRows };
        const end = cut ? range.start + Math.floor(options.cellBudget / columns.kept.length) : range.end;
        if (end === range.start || columns.kept.length === 0) return { kind: "rows", columns: columns.kept, rows: [], totalRows, cut };
        const records: Array<Record<string, unknown>> = await parquetReadObjects({
            file,
            metadata,
            columns: columns.kept,
            rowStart: range.start,
            rowEnd: end,
            rowFormat: "object",
            utf8: true,
            compressors: PARQUET_COMPRESSORS,
        });
        const rows = records.map((record) => keepCells(record, columns.kept, options.numericText, readCell));
        const storedTexts = storedTextsOf === undefined ? undefined : await textsInParquet(file, metadata, storedTextsOf, range.start, end);
        return { kind: "rows", columns: columns.kept, rows, totalRows, cut, storedTexts };
    } catch {
        return { kind: "unparsable" };
    }
}

/** The texts of one column for `storedTextsOf`. The reader builds no row, and the parser sees each text as the file stores it. */
async function textsInParquet(file: AsyncBuffer, metadata: FileMetaData, column: string, rowStart: number, rowEnd: number): Promise<string[]> {
    const texts = new Set<string>();
    await parquetRead({
        file,
        metadata,
        columns: [column],
        rowStart,
        rowEnd,
        compressors: PARQUET_COMPRESSORS,
        // The reader takes these parsers in place of its own, thus the set is whole.
        parsers: {
            ...DEFAULT_PARSERS,
            stringFromBytes: (stored: Uint8Array) => {
                const text: unknown = DEFAULT_PARSERS.stringFromBytes(stored);
                if (typeof text === "string") texts.add(text);
                return text;
            },
        },
    });
    return [...texts];
}

/**
 * Decode the bytes of one table in a decided format, with the columns, the range, and the budget of `options`. A
 * caller runs it in a decode worker (`lib/host-workers.ts`), because a table under the file cap can hold millions
 * of cells. `readCell` reads each value of a format with types. A report keeps no infinite number, and a view does.
 */
export async function decodeTable(
    format: TabularFormat,
    bytes: Uint8Array,
    options: TableDecodeOptions,
    readCell: ReadCell = coerceCell,
): Promise<TableDecode> {
    if (format === "parquet") return decodeParquet(bytes, options, readCell);
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    if (format === "json") return decodeJsonTable(text, options, readCell);
    return decodeDelimited(text, format === "tsv" ? "\t" : ",", options);
}

/**
 * Read the cells of one artifact through the host fast path. An over-cap file and a parse fault each give
 * back a fall-through. An extension that names no tabular format stops here.
 */
async function hostReadCells(
    { readAccess, session, cap = DEFAULT_CAP_BYTES }: ProductionResolverDeps,
    path: string,
    { file }: ReadyIdentity,
): Promise<HostRead> {
    const format = detectFormat(path);
    if (format === undefined) {
        return { kind: "unsupported-format", detail: `the file at ${path} has no supported tabular format, thus no reader is decided for it` };
    }
    if (file.size > cap) {
        return { kind: "fall-through", detail: `the file size of ${file.size} bytes is over the ${cap}-byte cap` };
    }
    // The decode slot is held from before the read, thus a read that waits for a slot holds no bytes.
    const held = await withDecodeSlot(undefined, async (run) => {
        // A file that changed since its identity gives no cells.
        const read = await readAccess.open(session, file, {}, async (open) => (open.file.version === file.version ? open.bytes(0, file.size) : undefined));
        const bytes = read.isOk() && read.value.kind === "ok" ? read.value.value : undefined;
        if (bytes === undefined) return undefined;
        return run({ kind: "table", bytes: ownBuffer(bytes), path, format, options: { cellBudget: HOST_CELL_BUDGET, numericText: false } });
    });
    // With no signal, the wait for the slot ends only with the slot.
    const decoded = held.isOk() ? held.value : undefined;
    if (decoded === undefined) {
        return { kind: "fall-through", detail: "the file could not be read" };
    }
    if (decoded.isErr()) {
        const failure = decoded.error.kind;
        const detail =
            failure === "out_of_memory"
                ? "the decode passed the memory of its worker"
                : failure === "timed_out"
                  ? "the decode passed the time limit of its worker"
                  : failure === "answer_too_large"
                    ? "the answer of the decode passed its size limit"
                    : PARSE_FAULT_DETAIL[format];
        return { kind: "fall-through", detail };
    }
    const table = decoded.value;
    switch (table.kind) {
        case "rows":
            return { kind: "rows", rows: table.rows };
        case "over_budget":
            return { kind: "fall-through", detail: `the table holds ${table.cells} cells, over the ${table.budget}-cell budget of the host read` };
        case "unparsable":
        case "missing_columns":
        case "entry":
            return { kind: "fall-through", detail: PARSE_FAULT_DETAIL[format] };
        default: {
            const unhandled: never = table;
            throw new Error(`unhandled table decode: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** The detail of a parse fault, for each format. */
const PARSE_FAULT_DETAIL: Record<TabularFormat, string> = {
    csv: "the delimited parse did not succeed",
    tsv: "the delimited parse did not succeed",
    json: "the JSON parse did not succeed",
    parquet: "the parquet read did not succeed",
};

/** One range of a hash. The bytes of a range are free before the next one loads, thus a huge file never loads into memory. */
const HASH_RANGE_BYTES = 8 * 1024 * 1024;

async function hashOf({ file, bytes }: OpenFile): Promise<string> {
    const hash = createHash("sha256");
    for (let at = 0; at < file.size; at += HASH_RANGE_BYTES) hash.update(await bytes(at, HASH_RANGE_BYTES));
    return `sha256:${hash.digest("hex")}`;
}

/** The identity of a file that the access component found. A cached hash serves only the version that it came from. */
async function identityOf(deps: ProductionResolverDeps, path: string, found: FindOutcome, fileType: string | null | undefined): Promise<Identity> {
    const { readAccess, session, readCache, onRead } = deps;
    const ready = (file: ReadableFile, hash: string): Identity => {
        onRead(workspaceReadOf({ target: file.target, version: file.version, size: file.size, part: { digest: hash } }, true));
        return { kind: "ready", fileType, file, hash };
    };
    if (found.kind === "out_of_scope") return { kind: "unreadable", detail: `the artifact path ${path} is outside the files that this session reads` };
    const unreadable: Identity = { kind: "unreadable", detail: `the artifact at ${path} is not readable` };
    if (found.kind !== "file") return unreadable;
    const key = found.file.target.canonical;
    const shared = readCache?.get(key);
    if (shared !== undefined && shared.version === found.file.version) return ready(found.file, shared.hash);
    const read = await readAccess.open(session, found.file, {}, hashOf);
    if (read.isErr() || read.value.kind !== "ok") return unreadable;
    const { file, value: hash } = read.value;
    readCache?.set(key, { version: file.version, hash });
    return ready(file, hash);
}

/**
 * Compute the identities of some artifacts: membership, the decision of the access component, and the hash of the
 * bytes. One listing serves each path of a folder. The find runs before the cache read, thus a deleted file is
 * unreadable even when the cache holds its bytes. `fileType` states a role, and the snapshot of this pass gives it, thus
 * the cache never carries a role from an earlier snapshot.
 */
async function computeIdentities(deps: ProductionResolverDeps, paths: readonly string[], snapshot: ReportSnapshot): Promise<ReadonlyMap<string, Identity>> {
    const pinned = paths.flatMap((path) => {
        const entry = snapshotEntry(snapshot, path);
        return entry === undefined ? [] : [{ path, fileType: entry.fileType }];
    });
    const identities = new Map<string, Identity>(paths.map((path) => [path, { kind: "missing" }]));
    if (pinned.length === 0) return identities;
    const found = await deps.readAccess.findEach(
        deps.session,
        pinned.map(({ path }) => path),
    );
    await allWithConcurrency(
        pinned.map(({ path, fileType }, index) => async () => {
            const identity: Identity = found.isErr()
                ? { kind: "unreadable", detail: `the artifact at ${path} is not readable` }
                : await identityOf(deps, path, presentAt(found.value, index, "the state of an artifact"), fileType);
            identities.set(path, identity);
        }),
        PREPARE_CONCURRENCY,
    );
    return identities;
}

/**
 * Give back the rows that an earlier pass read for these exact bytes, or `undefined` when nothing shared
 * them. The version compare is the whole guard: a file that changed holds a different version,
 * thus the earlier rows never answer for the new bytes.
 */
function sharedRows(readCache: ArtifactReadCache | undefined, identity: ReadyIdentity): Row[] | undefined {
    const held = readCache?.get(identity.file.target.canonical);
    return held?.version === identity.file.version ? held.rows : undefined;
}

/**
 * Share the rows of one clean read, thus the next pass over the same bytes parses nothing again. A failed
 * read is transient, thus only rows enter the cache.
 */
function shareRows(readCache: ArtifactReadCache | undefined, identity: ReadyIdentity, rows: Row[]): void {
    readCache?.set(identity.file.target.canonical, { version: identity.file.version, hash: identity.hash, rows });
}

/**
 * The read access that one reference makes on one artifact. `needsCells` is false for a whole-file
 * reference, because a file is pinned by its bytes and holds no cell to read.
 */
type Access = {
    readonly path: string;
    readonly hash: string;
    readonly needsCells: boolean;
};

/** The reads that one reference makes. A citation reads no artifact, and a derivation reads its inputs. */
function accessesOf(reference: Reference): Access[] {
    switch (reference.kind) {
        case "artifact-value":
        case "artifact-table":
            return [{ path: reference.path, hash: reference.hash, needsCells: true }];
        case "artifact-file":
            return [{ path: reference.path, hash: reference.hash, needsCells: false }];
        case "derivation":
            return reference.inputs.map((input) => ({ path: input.path, hash: input.hash, needsCells: true }));
        case "citation":
            return [];
    }
}

/** The read intent of every reference at one path: whether a cell is read, and each pinned hash a cell reads. */
type PathIntent = {
    needsCells: boolean;
    readonly cellHashes: Set<string>;
};

/**
 * Make the production resolver over the workspace root.
 *
 * The resolver holds a per-pass cache. `prepare` groups the references by artifact, reads each file one
 * time, and fills the cache. `resolve` then answers from the cache. A `resolve` with no prior `prepare`
 * still answers, and it writes what it read into the same cache. Thus the cost is one read for each
 * artifact on both paths, and never one read for each reference.
 */
export function createProductionResolver(deps: ProductionResolverDeps): ReferenceResolver {
    const { readCache } = deps;

    // The per-pass caches. `prepare` clears and refills them, thus a later pass reads the artifacts again.
    const idCache = new Map<string, Identity>();
    const cellsCache = new Map<string, Cells>();

    /**
     * Give back the identity of one path, from the cache after a prepare, or by a fresh read. A fresh read
     * enters the cache, thus a second reference at one path never streams the hash again.
     */
    async function getIdentity(path: string, snapshot: ReportSnapshot): Promise<Identity> {
        const cached = idCache.get(path);
        if (cached !== undefined) {
            return cached;
        }
        const identity = (await computeIdentities(deps, [path], snapshot)).get(path) ?? { kind: "missing" };
        idCache.set(path, identity);
        return identity;
    }

    /**
     * Give back the cells of one path, from the cache after a prepare, or by a fresh read. A fresh read
     * runs the host fast path. The outcome enters the cache, thus a second reference at one path reads
     * nothing again.
     */
    async function getCells(path: string, identity: ReadyIdentity): Promise<Cells> {
        const cached = cellsCache.get(path);
        if (cached !== undefined) {
            return cached;
        }
        const shared = sharedRows(readCache, identity);
        if (shared !== undefined) {
            const held: Cells = { kind: "rows", rows: shared };
            cellsCache.set(path, held);
            return held;
        }
        const read = await hostReadCells(deps, path, identity);
        if (read.kind === "rows") {
            const parsed: Cells = { kind: "rows", rows: read.rows };
            shareRows(readCache, identity, read.rows);
            cellsCache.set(path, parsed);
            return parsed;
        }
        const unavailable: Cells = read.kind === "unsupported-format" ? { kind: "unavailable", detail: read.detail } : fallThroughCells(path, read.detail);
        cellsCache.set(path, unavailable);
        return unavailable;
    }

    /**
     * The identity gate that a cell-reading reference passes before a read of cells.
     *
     * The gate answers membership, the hash of the bytes, and the file type. A hash mismatch fails before any
     * parse, thus a drifted file never reaches the host parser.
     */
    async function gateCells(
        reference: ArtifactValueReference | ArtifactTableReference,
        snapshot: ReportSnapshot,
    ): Promise<Result<Row[], UnresolvedReference>> {
        const identity = await getIdentity(reference.path, snapshot);
        if (identity.kind === "missing") {
            return err({ reference, reason: "artifact-missing", detail: `no artifact at ${reference.path}` });
        }
        if (identity.kind === "unreadable") {
            return err({ reference, reason: "unreadable-artifact", detail: identity.detail });
        }
        if (reference.hash !== identity.hash) {
            return err({ reference, reason: "hash-mismatch", detail: `expected ${reference.hash} but the artifact hash is ${identity.hash}` });
        }
        if (fileTypeHoldsNoCell(identity.fileType)) {
            return err({ reference, reason: "unreadable-artifact", detail: `the ${String(identity.fileType)} at ${reference.path} holds no cell to read` });
        }
        const cells = await getCells(reference.path, identity);
        if (cells.kind === "unavailable") {
            return err({ reference, reason: "extraction-unavailable", detail: cells.detail });
        }
        if (cells.kind === "unreadable") {
            return err({ reference, reason: "unreadable-artifact", detail: cells.detail });
        }
        return ok(cells.rows);
    }

    /** Walk the locator over the rows, and match the resolved cell against the authored belief. */
    function selectCell(reference: ArtifactValueReference, rows: Row[]): Result<ResolvedValue, UnresolvedReference> {
        const locator = reference.locator;
        const selection = selectRow(rows, locator);
        if (selection.isErr()) {
            return fail(reference, selection.error.reason, selection.error.detail);
        }

        // A real table holds an empty cell, and a parse gives it back as an absent key. An absent key is
        // not a value that a scalar reference can bind. An empty string is a value, thus it stays valid.
        // A cell that parsed as `null` never lands in a row: `coerceCell` drops it, so `null` is not
        // an absence the resolver can meet here.
        const cell: string | number | undefined = selection.value[locator.column];
        if (cell === undefined) {
            return fail(reference, "locator-out-of-range", `column ${locator.column} holds no value in the selected row`);
        }
        const valueFailure = checkValueAssertion(reference, reference.assert?.value, reference.assert?.tolerance, cell);
        return valueFailure !== undefined ? err(valueFailure) : ok({ type: "scalar", value: cell });
    }

    async function resolveArtifactValue(reference: ArtifactValueReference, snapshot: ReportSnapshot): Promise<Result<ResolvedValue, UnresolvedReference>> {
        const gated = await gateCells(reference, snapshot);
        return gated.isErr() ? err(gated.error) : selectCell(reference, gated.value);
    }

    async function resolveArtifactTable(reference: ArtifactTableReference, snapshot: ReportSnapshot): Promise<Result<ResolvedValue, UnresolvedReference>> {
        const gated = await gateCells(reference, snapshot);
        if (gated.isErr()) {
            return err(gated.error);
        }
        return readArtifactTable(reference, gated.value);
    }

    async function resolveArtifactFile(reference: ArtifactFileReference, snapshot: ReportSnapshot): Promise<Result<ResolvedValue, UnresolvedReference>> {
        const identity = await getIdentity(reference.path, snapshot);
        if (identity.kind === "missing") {
            return fail(reference, "artifact-missing", `no artifact at ${reference.path}`);
        }
        if (identity.kind === "unreadable") {
            return fail(reference, "unreadable-artifact", identity.detail);
        }
        if (reference.hash !== identity.hash) {
            return fail(reference, "hash-mismatch", `expected ${reference.hash} but the artifact hash is ${identity.hash}`);
        }
        return ok({ type: "file", path: reference.path, hash: identity.hash });
    }

    async function resolve(reference: Reference, snapshot: ReportSnapshot): Promise<Result<ResolvedValue, UnresolvedReference>> {
        switch (reference.kind) {
            case "artifact-value":
                return resolveArtifactValue(reference, snapshot);
            case "artifact-table":
                return resolveArtifactTable(reference, snapshot);
            case "artifact-file":
                return resolveArtifactFile(reference, snapshot);
            case "derivation":
                return resolveDerivation(reference, snapshot, resolveArtifactValue);
            case "citation":
                return resolveCitation(reference, snapshot);
        }
    }

    async function prepare(references: readonly Reference[], snapshot: ReportSnapshot): Promise<void> {
        idCache.clear();
        cellsCache.clear();

        // Group the read intent by path. Two references at one path share one file read.
        const byPath = new Map<string, PathIntent>();
        for (const reference of references) {
            for (const access of accessesOf(reference)) {
                let intent = byPath.get(access.path);
                if (intent === undefined) {
                    intent = { needsCells: false, cellHashes: new Set<string>() };
                    byPath.set(access.path, intent);
                }
                if (access.needsCells) {
                    intent.needsCells = true;
                    intent.cellHashes.add(access.hash);
                }
            }
        }

        const entries = [...byPath.entries()];
        for (const [path, identity] of await computeIdentities(deps, [...byPath.keys()], snapshot)) idCache.set(path, identity);

        // Read cells for each cell-reading path whose hash of the bytes matches an expected pin. A hash that no
        // pin expects means every reference at the path mismatches, thus no parse runs on a drifted file.
        const cellTargets: Array<{ path: string; identity: ReadyIdentity }> = [];
        for (const [path, intent] of entries) {
            const identity = idCache.get(path);
            if (intent.needsCells && identity !== undefined && identity.kind === "ready" && intent.cellHashes.has(identity.hash)) {
                cellTargets.push({ path, identity });
            }
        }
        // An earlier pass over these exact bytes already paid for the rows. Take them, thus the second pass
        // of one analysis parses nothing again.
        const pending: Array<{ path: string; identity: ReadyIdentity }> = [];
        for (const target of cellTargets) {
            const shared = sharedRows(readCache, target.identity);
            if (shared !== undefined) {
                cellsCache.set(target.path, { kind: "rows", rows: shared });
            } else {
                pending.push(target);
            }
        }
        const reads = await allWithConcurrency(
            pending.map((target) => async () => ({ target, read: await hostReadCells(deps, target.path, target.identity) })),
            PREPARE_CONCURRENCY,
        );

        for (const { target, read } of reads) {
            if (read.kind === "rows") {
                cellsCache.set(target.path, { kind: "rows", rows: read.rows });
                shareRows(readCache, target.identity, read.rows);
            } else if (read.kind === "unsupported-format") {
                cellsCache.set(target.path, { kind: "unavailable", detail: read.detail });
            } else {
                cellsCache.set(target.path, fallThroughCells(target.path, read.detail));
            }
        }
    }

    return { resolve, prepare };
}
