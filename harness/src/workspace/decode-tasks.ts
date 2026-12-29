/**
 * The decodes of untrusted file content that run in a decode worker (`lib/host-workers.ts`): a table, the columns of a
 * Parquet file, the files of a compressed file, the text of a PDF, the start of a gzip file, the header readout of a
 * container, the PNG of an SVG, the PNG of a chart card, the card of a view of a table, and the counts of its regions. The host reads the bytes through the read of the workspace, which confines the path,
 * and sends a copy. The decode worker opens a named entry of a compressed file, decodes it, and sends the answer.
 *
 * An expected outcome (a missing entry, a table over the budget, a damaged file) is a variant of the answer. Only a
 * fault of the worker itself fails the task.
 */

import { Gunzip } from "fflate";

import type { TableRegionPlace } from "../contracts/file-regions.js";
import { readTypedCell } from "../contracts/table-cell.js";
import { readContainer, type HostContainerFormat } from "../input-scan/container-readout.js";
import type { PrefixReadout } from "../input-scan/readout.js";
import { readPdfText, type PdfText } from "../lib/pdf-text.js";
import { svgPng, type SvgPng } from "../lib/svg-png.js";
import { errorMessageOf } from "../lib/thrown.js";
import { parquetColumns, type ParquetColumns } from "../report-model/parquet-footer.js";
import { loadChartRuntime, renderCardSvg } from "../report-render/chart-export.js";
import type { ChartExportSize } from "../report-render/design.js";
import { viewCard, type ViewCardAnswer, type ViewCardInput, type ViewFileRows, type ViewFiles } from "../report-render/view-card.js";
import { chartParts, regionCount, ruleColumns, viewColumns, viewTable, type RegionCount } from "../report-render/view-rows.js";
import { decodeTable, type TableDecode, type TableDecodeOptions, type TabularFormat } from "../report-model/production-resolver.js";
import { listArchive, readArchiveEntry, type ArchiveEntry, type ArchiveKind, type EntryRefusal } from "../tools/script/archive.js";

/** One entry of a compressed file that a read names, and the cap of its decompressed bytes. */
export type ArchiveEntryRef = { readonly kind: ArchiveKind; readonly entry: string; readonly entryCap: number };

export type TableTask = {
    readonly kind: "table";
    readonly bytes: ArrayBuffer;
    readonly path: string;
    readonly archive?: ArchiveEntryRef;
    readonly format: TabularFormat;
    readonly options: TableDecodeOptions;
};

export type ArchiveListTask = { readonly kind: "archive-list"; readonly bytes: ArrayBuffer; readonly path: string; readonly archive: ArchiveKind };

export type PdfTextTask = {
    readonly kind: "pdf-text";
    readonly bytes: ArrayBuffer;
    readonly path: string;
    readonly archive?: ArchiveEntryRef;
    readonly first: number;
    readonly last: number;
};

/** The starts of gzip files, each one cut from the start of its file. The worker decompresses each to at most `cap` bytes. */
export type GzipStartsTask = { readonly kind: "gzip-starts"; readonly starts: readonly ArrayBuffer[]; readonly cap: number };

/** The header readout of a container from the whole bytes of the document. */
export type ContainerReadoutTask = {
    readonly kind: "container-readout";
    readonly bytes: ArrayBuffer;
    readonly path: string;
    readonly format: HostContainerFormat;
};

/** The PNG of one SVG at a width. `wasm` and `fonts` are the paths of the files that draw it. */
export type SvgPngTask = {
    readonly kind: "svg-png";
    readonly bytes: ArrayBuffer;
    readonly widthPx: number;
    readonly wasm: string;
    readonly fonts: readonly string[];
};

/** The PNG of the option of a chart card, which a model wrote. The draw blocks its process for as long as the option asks. */
export type CardPngTask = {
    readonly kind: "card-png";
    readonly option: Record<string, unknown>;
    readonly size: ChartExportSize;
    readonly wasm: string;
    readonly fonts: readonly string[];
};

/** One file of a view. */
export type ViewFile = Pick<TableTask, "path" | "bytes" | "archive" | "format">;

/** The most decompressed bytes and the most cells of the used columns, over all files of a view. */
export type ViewBudget = { readonly bytes: number; readonly cells: number };

/** The card of a view from its file, the files of its trees, and the file of its tests. The rows stay in the worker. */
export type ViewCardTask = { readonly kind: "view-card"; readonly files: ViewFiles<ViewFile>; readonly budget: ViewBudget } & ViewCardInput;

/** The count of the rows of each region of a table. The rows stay in the worker, and at most `cellBudget` cells load. */
export type RegionCountTask = {
    readonly kind: "region-count";
    readonly places: readonly TableRegionPlace[];
    readonly mostNames: number;
    readonly cellBudget: number;
} & ViewFile;

/** The columns and the count of the rows of a Parquet file, from the bytes of its footer. */
export type ParquetColumnsTask = { readonly kind: "parquet-columns"; readonly bytes: ArrayBuffer };

export type DecodeTask = TableTask | ParquetColumnsTask | ArchiveListTask | PdfTextTask | GzipStartsTask | ContainerReadoutTask | RegionCountTask;
export type DrawTask = SvgPngTask | CardPngTask | ViewCardTask;
export type HostTask = DecodeTask | DrawTask;

/** A named entry that did not open. */
export type EntryAnswer = { readonly kind: "entry"; readonly refusal: EntryRefusal };

export type TableAnswer = TableDecode | EntryAnswer;
/** A decode that gave no row. */
export type TableRefusal = Exclude<TableAnswer, { kind: "rows" }>;
export type ArchiveListAnswer = { readonly kind: "entries"; readonly entries: ArchiveEntry[] } | EntryAnswer;
/** `detail` of an unreadable PDF is the message of the parser. */
export type PdfTextAnswer = { readonly kind: "text"; readonly text: PdfText } | { readonly kind: "unreadable"; readonly detail: string } | EntryAnswer;

/** The decompressed start of each gzip start, in the order of the task. A start that gives no byte is `undefined`. */
export type GzipStartsAnswer = { readonly kind: "starts"; readonly starts: readonly (Uint8Array | undefined)[] };

export type ParquetColumnsAnswer = ({ readonly kind: "columns" } & ParquetColumns) | { readonly kind: "unparsable" };

export type ContainerReadoutAnswer = { readonly kind: "readout"; readonly readout: PrefixReadout };

export type HostTaskAnswer<T extends HostTask> = T extends TableTask
    ? TableAnswer
    : T extends ParquetColumnsTask
      ? ParquetColumnsAnswer
      : T extends ArchiveListTask
        ? ArchiveListAnswer
        : T extends PdfTextTask
          ? PdfTextAnswer
          : T extends GzipStartsTask
            ? GzipStartsAnswer
            : T extends ContainerReadoutTask
              ? ContainerReadoutAnswer
              : T extends SvgPngTask | CardPngTask
                ? SvgPng
                : T extends ViewCardTask
                  ? ViewCardAnswer | FileRefusal | OverBudget
                  : T extends RegionCountTask
                    ? { readonly kind: "counts"; readonly counts: RegionCount[] } | TableRefusal
                    : never;

/** The file of a view that gave no row, and why. */
type FileRefusal = { readonly kind: "file"; readonly path: string; readonly refusal: TableRefusal };

/** The files of a view that fit one by one, and not together. */
type OverBudget = { readonly kind: "over_bytes" } | { readonly kind: "over_cells"; readonly cells: number };

/** The bytes that a read names: the file itself, or its named entry. */
function namedBytes(bytes: ArrayBuffer, path: string, archive: ArchiveEntryRef | undefined): Buffer | EntryAnswer {
    const content = Buffer.from(bytes);
    if (archive === undefined) return content;
    const opened = readArchiveEntry(archive.kind, path, content, archive.entry, archive.entryCap);
    return opened.isOk() ? opened.value : { kind: "entry", refusal: opened.error };
}

/** The input of one push to the inflater. A push of a small input stops the inflate soon after `cap`, also for a highly compressed start. */
const GZIP_PUSH_BYTES = 1_024;

/**
 * The decompressed start of one gzip start, at most `cap` bytes past one push. The start is a cut of its file, thus
 * the stream never ends, and the inflater gives what the bytes before the cut hold. A damaged stream keeps the
 * bytes that it gave before the damage.
 */
function gzipStart(start: Uint8Array, cap: number): Uint8Array | undefined {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const inflater = new Gunzip((chunk) => {
        chunks.push(chunk);
        size += chunk.length;
    });
    try {
        for (let offset = 0; offset < start.length && size < cap; offset += GZIP_PUSH_BYTES) inflater.push(start.subarray(offset, offset + GZIP_PUSH_BYTES));
    } catch {
        // The bytes before the damage stay a valid start.
    }
    return size === 0 ? undefined : Buffer.concat(chunks).subarray(0, cap);
}

/** The rows of the files of a view. Each file takes its part of the one budget. */
async function viewFileRows({ files, view, budget }: ViewCardTask): Promise<ViewFiles<ViewFileRows> | FileRefusal | OverBudget> {
    let bytes = 0;
    let cells = 0;
    const rowsOf = async (file: ViewFile, columns: readonly string[] | undefined, grouped?: string): Promise<ViewFileRows | FileRefusal | OverBudget> => {
        const { path, archive, format } = file;
        const refused = (refusal: TableRefusal): FileRefusal => ({ kind: "file", path, refusal });
        const named = namedBytes(file.bytes, path, archive && { ...archive, entryCap: Math.min(archive.entryCap, budget.bytes - bytes) });
        if ("kind" in named) return named.refusal.kind === "too_large" && bytes > 0 ? { kind: "over_bytes" } : refused(named);
        bytes += named.byteLength;
        if (bytes > budget.bytes) return { kind: "over_bytes" };
        const decoded = await decodeTable(
            format,
            named,
            { columns, cellBudget: budget.cells - cells, numericText: false, storedTextsOf: grouped },
            readTypedCell,
        );
        if (decoded.kind === "over_budget" && cells > 0) return { kind: "over_cells", cells: cells + decoded.cells };
        if (decoded.kind !== "rows") return refused(decoded);
        cells += decoded.rows.length * decoded.columns.length;
        const categories = grouped === undefined || decoded.storedTexts === undefined ? undefined : new Map([[grouped, decoded.storedTexts]]);
        return { columns: decoded.columns, rows: decoded.rows, hasTypes: format === "parquet" || format === "json", categories };
    };

    // Only a map of cells draws its groups in the order of the file.
    const table = await rowsOf(files.table, viewColumns(view), view.chart.type === "embedding" ? view.chart.group : undefined);
    if ("kind" in table) return table;
    const parts = chartParts(view.chart);
    const trees: { x?: ViewFileRows; y?: ViewFileRows } = {};
    for (const axis of ["x", "y"] as const) {
        const file = files.trees[axis];
        const tree = parts.trees?.[axis];
        if (file === undefined || tree === undefined) continue;
        const rows = await rowsOf(file, [tree.parent, tree.child, tree.height]);
        if ("kind" in rows) return rows;
        trees[axis] = rows;
    }
    // Each column, because a filter of the view can name one that the chart does not read.
    const tests = files.tests === undefined ? undefined : await rowsOf(files.tests, undefined);
    if (tests !== undefined && "kind" in tests) return tests;
    if (files.track === undefined || parts.track === undefined) return { table, trees, tests };
    const { dataPath: _path, ...columns } = parts.track;
    const track = await rowsOf(files.track, Object.values(columns));
    return "kind" in track ? track : { table, trees, tests, track };
}

/** The counts, in the order of the places. A column that is gone fails only the regions that need it. */
async function regionCounts(task: RegionCountTask): Promise<HostTaskAnswer<RegionCountTask>> {
    const { path, archive, format, places, mostNames, cellBudget } = task;
    const named = namedBytes(task.bytes, path, archive);
    if ("kind" in named) return named;
    const wanted = [...new Set(places.flatMap((place) => [...ruleColumns(place), ...(place.nameColumn === null ? [] : [place.nameColumn])]))];
    const decode = (columns: readonly string[]): Promise<TableDecode> =>
        decodeTable(format, named, { columns, cellBudget, numericText: false, cutAtBudget: true }, readTypedCell);
    let decoded = await decode(wanted);
    if (decoded.kind === "missing_columns") {
        const { missing } = decoded;
        decoded = await decode(wanted.filter((column) => !missing.includes(column)));
    }
    if (decoded.kind !== "rows") return decoded;
    const { columns, rows, totalRows } = decoded;
    const table = viewTable(columns, rows, format === "parquet" || format === "json");
    // No format of this task has sheets.
    const countOf = (place: TableRegionPlace): RegionCount =>
        place.sheet === null ? regionCount(place, table, totalRows, mostNames) : { status: "absent_sheet", sheet: place.sheet };
    return { kind: "counts", counts: places.map(countOf) };
}

/** Run one decode task. The worker entry calls it, and a test can call it in its own process. */
export async function runDecodeTask(task: HostTask): Promise<HostTaskAnswer<HostTask>> {
    switch (task.kind) {
        case "table": {
            const named = namedBytes(task.bytes, task.path, task.archive);
            if ("kind" in named) return named;
            return decodeTable(task.format, named, task.options);
        }
        case "parquet-columns": {
            const read = parquetColumns(new Uint8Array(task.bytes));
            return read === undefined ? { kind: "unparsable" } : { kind: "columns", ...read };
        }
        case "archive-list": {
            const listed = listArchive(task.archive, task.path, Buffer.from(task.bytes));
            return listed.isOk() ? { kind: "entries", entries: listed.value } : { kind: "entry", refusal: listed.error };
        }
        case "pdf-text": {
            const named = namedBytes(task.bytes, task.path, task.archive);
            if ("kind" in named) return named;
            try {
                return { kind: "text", text: await readPdfText(named, { first: task.first, last: task.last }) };
            } catch (cause) {
                return { kind: "unreadable", detail: errorMessageOf(cause) ?? "an unknown fault" };
            }
        }
        case "gzip-starts":
            return { kind: "starts", starts: task.starts.map((start) => gzipStart(new Uint8Array(start), task.cap)) };
        case "container-readout":
            return { kind: "readout", readout: readContainer(task.format, task.path, task.bytes) };
        case "svg-png":
            return svgPng({ svg: new Uint8Array(task.bytes), widthPx: task.widthPx, wasm: task.wasm, fonts: task.fonts });
        case "card-png": {
            const svg = renderCardSvg(await loadChartRuntime(), task.option, task.size);
            if (svg.isErr()) return { kind: "unreadable", detail: `the chart runtime refused the option: ${svg.error}` };
            return svgPng({ svg: new TextEncoder().encode(svg.value), widthPx: task.size.widthPx, wasm: task.wasm, fonts: task.fonts });
        }
        case "view-card": {
            const files = await viewFileRows(task);
            return "kind" in files ? files : viewCard(task, files);
        }
        case "region-count":
            return regionCounts(task);
        default: {
            const unhandled: never = task;
            throw new Error(`unhandled decode task: ${JSON.stringify(unhandled)}`);
        }
    }
}
