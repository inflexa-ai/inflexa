/**
 * The build of the report view: the block document and its resolved evidence give one JSON value.
 *
 * The build is a pure function of its inputs. The bytes of a figure come through `readFigure`, because a build
 * reads no file itself. A view past its limit refuses before a figure that passes the limit is read, thus an
 * oversized figure costs no memory.
 */

import { err, ok, type Result } from "neverthrow";

import type { ReportDocument } from "../contracts/report-blocks.js";
import { declaredForColumn, type ArtifactTableReference, type Reference } from "../contracts/report-reference.js";
import type {
    ReportView,
    ReportViewChart,
    ReportViewColumn,
    ReportViewMetric,
    ReportViewSource,
    ReportViewTable,
    ReportViewValue,
} from "../contracts/report-view.js";
import { nullProtoRecord } from "../lib/null-proto.js";
import { parseJsonAs } from "../lib/parse-json.js";
import { UnknownRecordSchema } from "../lib/unknown-containers.js";
import { walkBlocks, type AnyBlock } from "../report-model/block-walk.js";
import { citationRecordOf, type CitationRecords, type StepNames } from "../report-model/reference-resolver.js";
import { chartPageSize, SCATTER_CROWD_ROWS } from "./design.js";
import { DEFAULT_CHART_OPTS, deriveChart, type ChartOpts, type EchartOption } from "./chart.js";
import { loadChartRuntime, plottedPoints, thinPointLayers } from "./chart-export.js";
import { imageDataUrl } from "./figure-image.js";
import { formatNumberCell, holdsANumber, selectColumnKind, selectNumberKind, smallestPositiveValue } from "./number-format.js";
import { citationKeyOf, ReferenceLedger } from "./references.js";
import { columnLabel } from "./report-text.js";
import type { RenderProblem, RenderValue, RenderValues } from "./types.js";

/** The largest count of rows that one table of a view keeps. */
export const VIEW_TABLE_ROW_LIMIT = 20_000;

/** The largest JSON of one view, in bytes. */
export const VIEW_BYTE_LIMIT = 32 * 1024 * 1024;

/** The count of the largest blocks that a refusal of an oversized view names. */
const LARGEST_BLOCKS = 5;

/** The derivation of one table of the session: the file that the script wrote, the script, and the pinned files that it read. */
export type ViewDerivation = {
    readonly outputPath: string;
    readonly script: string;
    readonly scriptName?: string | undefined;
    readonly scriptHash: string;
    readonly sources: ReadonlyArray<{ readonly path: string; readonly hash: string }>;
};

/** One figure to read: the block that shows it, its path, and the hash that the report pins. */
export type ViewFigure = {
    readonly blockId: string;
    readonly path: string;
    readonly hash: string;
};

/** The bytes of a figure with its media type, its size when it passes the limit of the read, or the reason that it cannot show. */
export type FigureRead =
    | { readonly outcome: "read"; readonly mediaType: string; readonly bytes: Uint8Array }
    | { readonly outcome: "too-large"; readonly bytes: number }
    | { readonly outcome: "unreadable"; readonly detail: string };

export type ViewInput = {
    readonly document: ReportDocument;
    readonly values: RenderValues;
    readonly citationRecords?: CitationRecords;
    readonly derivations?: readonly ViewDerivation[];
    readonly stepNames?: StepNames;
    /** Reads one figure. A figure of more than `maxBytes` gives its size, and no byte of it is read. */
    readonly readFigure: (figure: ViewFigure, maxBytes: number) => Promise<FigureRead>;
};

export type ViewOpts = {
    readonly chart: ChartOpts;
    readonly byteLimit: number;
};

export const DEFAULT_VIEW_OPTS: ViewOpts = { chart: DEFAULT_CHART_OPTS, byteLimit: VIEW_BYTE_LIMIT };

/**
 * Build the view of one finished document. The build collects each problem of each block, thus one call names them all. It
 * stops at the block that passes the byte limit.
 */
export async function buildReportView(input: ViewInput, opts: ViewOpts = DEFAULT_VIEW_OPTS): Promise<Result<ReportView, RenderProblem[]>> {
    const { document } = input;
    const { byteLimit } = opts;
    const problems: RenderProblem[] = [];
    const figures: ViewFigure[] = [];
    const values = nullProtoRecord<ReportViewValue>();
    const view: ReportView = { version: 1, document, values, ...referencesOf(input) };

    const blocks = [...atomBlocks(document.sections)];
    const sizes = new Map(blocks.map((block) => [block.id, jsonBytes(block)]));
    let bytes = jsonBytes(view);
    let entries = 0;
    /** Count one entry of `values`: its separator, its key, its colon, and its value. */
    const count = (blockId: string, valueBytes: number): void => {
        bytes += (entries > 0 ? 1 : 0) + jsonBytes(blockId) + 1 + valueBytes;
        entries += 1;
        sizes.set(blockId, (sizes.get(blockId) ?? 0) + valueBytes);
    };

    for (const block of blocks) {
        if (bytes > byteLimit) break;
        const value = Object.hasOwn(input.values, block.id) ? input.values[block.id] : undefined;
        if (block.kind === "figure" && value?.type === "file") {
            figures.push({ blockId: block.id, path: block.binding.path, hash: block.binding.hash });
            continue;
        }
        const built = await blockValue(block, value, opts.chart);
        if (built.isErr()) {
            problems.push(built.error);
        } else if (built.value !== undefined) {
            values[block.id] = built.value;
            count(block.id, jsonBytes(built.value));
        }
    }
    if (problems.length > 0) return err(problems);

    for (const figure of figures) {
        if (bytes > byteLimit) break;
        const read = await input.readFigure(figure, rawBytesWithin(byteLimit - bytes));
        switch (read.outcome) {
            case "unreadable":
                problems.push({ blockId: figure.blockId, kind: "unreadable-figure", detail: read.detail });
                break;
            case "too-large":
                count(figure.blockId, base64Bytes(read.bytes));
                break;
            case "read": {
                const value: ReportViewValue = { type: "figure", src: imageDataUrl(read.mediaType, read.bytes) };
                values[figure.blockId] = value;
                count(figure.blockId, jsonBytes(value));
                break;
            }
        }
    }
    if (bytes > byteLimit) problems.push(...oversized(sizes, byteLimit));
    return problems.length > 0 ? err(problems) : ok(view);
}

export type AtomBlock = Exclude<AnyBlock, { kind: "section" }>;

/** Each block that is no section, in document order. */
export function* atomBlocks(blocks: readonly AnyBlock[]): Generator<AtomBlock> {
    for (const block of blocks) {
        if (block.kind === "section") yield* atomBlocks(block.blocks);
        else yield block;
    }
}

type TableValue = Extract<RenderValue, { type: "table" }>;

/** The view value of one block, or `undefined` for a block that shows no value. The caller reads the file of a figure. */
async function blockValue(block: AtomBlock, value: RenderValue | undefined, chart: ChartOpts): Promise<Result<ReportViewValue | undefined, RenderProblem>> {
    switch (block.kind) {
        case "text":
        case "claim":
        case "citation":
            return ok(undefined);
        case "metric":
            return value?.type === "scalar" ? ok(metricValue(block.label, value.value)) : err(valueProblem(block.id, "scalar", value));
        case "table":
            return value?.type === "table" ? ok(tableValue(block.binding, value)) : err(valueProblem(block.id, "table", value));
        case "chart":
            return value?.type === "table" ? chartValue(block, value, chart) : err(valueProblem(block.id, "table", value));
        case "figure":
            return err(valueProblem(block.id, "file", value));
    }
}

/** The label names the value, thus it selects the number kind. */
function metricValue(label: string, value: string | number): ReportViewMetric {
    const { text, full } = formatNumberCell(value, selectNumberKind(label, value));
    return full === undefined ? { type: "metric", text } : { type: "metric", text, full };
}

function tableValue(binding: ArtifactTableReference, value: TableValue): ReportViewTable {
    const names = value.columns ?? Object.keys(value.rows[0] ?? {});
    return {
        type: "table",
        columns: names.map((name) => tableColumn(binding, value, name)),
        rows: value.rows.slice(0, VIEW_TABLE_ROW_LIMIT).map((row) => names.map((name) => cellOf(row, name))),
        total: value.total ?? value.rows.length,
    };
}

/** One cell. JSON holds no number that is not finite, thus such a cell reads as absent, the same as a cell that the row lacks. */
function cellOf(row: Readonly<Record<string, string | number>>, name: string): string | number | null {
    const cell = Object.hasOwn(row, name) ? row[name] : undefined;
    return cell === undefined || (typeof cell === "number" && !Number.isFinite(cell)) ? null : cell;
}

/**
 * The display of one column. A column where one cell parses as a number takes the number filter. A probability
 * column carries its smallest positive value as the bound of a stored zero.
 */
function tableColumn(binding: ArtifactTableReference, value: TableValue, name: string): ReportViewColumn {
    const cells = value.rows.map((row) => cellOf(row, name) ?? undefined);
    const kind = selectColumnKind(name, declaredForColumn(binding.columnMeanings, name));
    const column: ReportViewColumn = {
        name,
        label: columnLabel(binding, name),
        kind,
        filter: holdsANumber(cells) ? "number" : "text",
    };
    const bound = kind === "scientific" ? smallestPositiveValue(cells) : undefined;
    return bound === undefined ? column : { ...column, bound };
}

async function chartValue(block: Extract<AtomBlock, { kind: "chart" }>, value: TableValue, opts: ChartOpts): Promise<Result<ReportViewChart, RenderProblem>> {
    const inputs = { statistics: value.statistics, track: value.track, trees: value.trees };
    const derived = deriveChart(block, value.rows, value.columns, inputs, opts);
    if (derived.isErr()) return err(derived.error);
    const { bodyPx, widthPx } = derived.value;
    let option: EchartOption = derived.value.option;
    if (plottedPoints(option) > SCATTER_CROWD_ROWS) {
        const thinned = thinPointLayers(await loadChartRuntime(), option, chartPageSize(bodyPx, widthPx));
        if (thinned.isErr()) {
            return err({ blockId: block.id, kind: "invalid-chart-input", detail: `The chart runtime refused to draw the chart: ${thinned.error}` });
        }
        option = thinned.value;
    }
    const chart: ReportViewChart = { type: "chart", option: jsonOption(option), heightPx: bodyPx };
    return ok(widthPx === undefined ? chart : { ...chart, widthPx });
}

/** The option as its own JSON gives it back. An `undefined` member goes here, thus a saved view reads back equal. */
function jsonOption(option: EchartOption): EchartOption {
    return parseJsonAs(JSON.stringify(option), UnknownRecordSchema);
}

/** The reference list with the marker of each entry, and the bibliography of each cited key. */
function referencesOf({ document, citationRecords, derivations, stepNames }: ViewInput): Pick<ReportView, "citations" | "sources" | "markers"> {
    const ledger = new ReferenceLedger();
    const markers = nullProtoRecord<number[]>();
    const citations = nullProtoRecord<ReportView["citations"][string]>();
    for (const { blockId, reference } of walkBlocks(document.sections).references) {
        (markers[blockId] ??= []).push(ledger.mark(reference));
        if (reference.kind !== "citation") continue;
        const key = citationKeyOf(reference);
        const record = citationRecordOf(citationRecords, key);
        if (record !== undefined) citations[key] = record;
    }
    const byOutput = new Map((derivations ?? []).map((derivation) => [derivation.outputPath, derivation]));
    return { citations, sources: ledger.entries().map((reference) => sourceOf(reference, byOutput, stepNames)), markers };
}

function sourceOf(reference: Reference, byOutput: ReadonlyMap<string, ViewDerivation>, stepNames: StepNames | undefined): ReportViewSource {
    if (!("path" in reference)) return { reference };
    const source: ReportViewSource = { reference };
    const step = stepOfPath(reference.path, stepNames);
    if (step !== undefined) source.step = step;
    const derivation = byOutput.get(reference.path);
    if (derivation !== undefined) {
        const { script, scriptName, scriptHash, sources } = derivation;
        source.derivation = { script, scriptHash, sources: sources.map(({ path, hash }) => ({ path, hash })) };
        if (scriptName !== undefined) source.derivation.scriptName = scriptName;
    }
    return source;
}

/** The step that made a file of a run, `runs/<run>/<step>/...`, or `undefined` where the snapshot holds no name for it. */
function stepOfPath(path: string, stepNames: StepNames | undefined): ReportViewSource["step"] {
    const [root, runId, stepId] = path.split("/");
    if (stepNames === undefined || root !== "runs" || runId === undefined || stepId === undefined) return undefined;
    const steps = Object.hasOwn(stepNames, runId) ? stepNames[runId] : undefined;
    const name = steps !== undefined && Object.hasOwn(steps, stepId) ? steps[stepId] : undefined;
    return name === undefined ? undefined : { id: stepId, name };
}

function valueProblem(blockId: string, expected: RenderValue["type"], actual: RenderValue | undefined): RenderProblem {
    if (actual === undefined) return { blockId, kind: "missing-value", detail: `The block needs a ${expected} value.` };
    return { blockId, kind: "wrong-shape", detail: `The block needs a ${expected} value, but its value is a ${actual.type}.` };
}

/** One problem for each of the largest blocks that the build counted before it passed the limit. */
function oversized(sizes: ReadonlyMap<string, number>, limit: number): RenderProblem[] {
    const largest = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, LARGEST_BLOCKS);
    return largest.map(([blockId, size]) => ({
        blockId,
        kind: "view-too-large",
        detail: `The report passes the limit of ${mebibytes(limit)}. This block takes ${mebibytes(size)}. Bound the rows of a table, shorten a long text, or remove or replace a large figure.`,
    }));
}

function mebibytes(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value));
}

function base64Bytes(rawBytes: number): number {
    return Math.ceil(rawBytes / 3) * 4;
}

/** The largest count of raw bytes whose base64 text fits in a count of bytes. */
function rawBytesWithin(bytes: number): number {
    return Math.max(0, Math.floor(bytes / 4) * 3);
}
