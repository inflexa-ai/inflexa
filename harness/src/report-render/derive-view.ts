/**
 * The chart of a view of a table, with its facts: the one derivation for the picture of the agent and for the plot of the
 * workbench, thus both show the same rows, names, and counts.
 *
 * Browser-safe.
 */

import { err, ok, type Result } from "neverthrow";

import type { ChartBlock } from "../contracts/report-blocks.js";
import { declaredForColumn, type ArtifactTableReference } from "../contracts/report-reference.js";
import { rolesOf } from "../contracts/view.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { Alterations } from "./alterations.js";
import { onePathLayers } from "./chart-export.js";
import { countChartRows, countedMarkRows } from "./count-chart-rows.js";
import { kmEstimate, type KmEstimate } from "./km-estimate.js";
import { deriveChart, LARGE_SCATTER_THRESHOLD, type Cell, type ChartRow, type DerivedChart, type EchartOption, type MarkSettings } from "./chart.js";
import { SCATTER_CROWD_ROWS } from "./design.js";
import { statisticText, toNumber, type ChartGroup } from "./figures/common.js";
import { upsetSummary } from "./figures/upset.js";
import { groupTests } from "./p-brackets.js";
import type { RenderTrack } from "./types.js";
import { MAX_FACT_GROUPS, MAX_FACT_INTERSECTIONS, MAX_FACT_NAMES, shortText, type ViewFacts } from "./view-facts.js";
import { drawSettings, groupHider, isInPlot, type ChartSize, type LookedChart } from "./view-look.js";
import { allRows, cellOf, chartColumns, chartParts, chartRows, shownRows, viewTable, type ChartView, type ViewTable } from "./view-rows.js";
import { statisticSourceRows, viewStatistics, type CalculatedChart } from "./view-statistics.js";

/**
 * The tables of a view: its own, the ones of the trees of a heatmap, and the one of the tests of a bar chart or a box
 * plot, and the one of the domains of a lollipop or of the genes of a locus. `tests` holds each column of its file, because
 * a filter of the view also picks the tests.
 */
export type ViewTables = {
    readonly table: ViewTable;
    readonly trees: { readonly x?: ViewTable; readonly y?: ViewTable };
    readonly tests?: ViewTable;
    readonly track?: ViewTable;
};

/** The counts of the data reader, in place of the rows of a table that is too large. */
export type CountedTable = { readonly alterations: Alterations };

const NO_ROWS: ViewTables = { table: viewTable([], [], true), trees: {} };

/** `shown` is the place in the file of each row of the chart. */
export type DerivedView = DerivedChart &
    Pick<LookedChart, "seriesGroups"> & {
        readonly shown: readonly number[];
        readonly facts: ViewFacts;
        readonly countedMarks?: number | undefined;
    };

/** A bin of a chart of the page is about 3 pixels wide at this count. One far value can ask for many more. */
const MAX_VIEW_BINS = 200;

/** Each group of a histogram holds each bin. */
const MAX_HISTOGRAM_GROUPS = 500;

/** Derive the chart of a view from its tables. `size` is the size of the chart in an app, and the page has its own. The error is a sentence for the reader of a refusal. */
export function deriveView(view: ChartView, tables: ViewTables | CountedTable, size?: ChartSize): Result<DerivedView, string> {
    const alterations = "alterations" in tables ? tables.alterations : undefined;
    const { table, trees, tests: testTable, track } = "alterations" in tables ? NO_ROWS : tables;
    const shown = alterations === undefined ? shownRows(view, table) : ok([]);
    if (shown.isErr()) return err(shown.error);
    const counted = { file: alterations?.rows ?? table.rowCount, shown: alterations?.matching ?? shown.value.length };
    if (counted.shown === 0) return err(`no row passes the filters of the view, and the file has ${String(counted.file)} rows; nothing was drawn`);

    const fault = markFault(view, table, shown.value);
    if (fault !== undefined) return err(fault);
    const counts = countChartRows(view.chart, table, shown.value);
    if (counts.isErr()) return err(counts.error);
    const aggregated = counts.value;
    const tests = groupTests(view, testTable);
    if (tests.isErr()) return err(tests.error);

    const marks: MarkSettings = {
        means: aggregated === undefined,
        counted: aggregated !== undefined,
        samples: aggregated === undefined ? view.look.samples : false,
        arrangement: chartParts(view.chart).arrangement ?? "stacked",
        donut: chartParts(view.chart).donut ?? false,
        maxBins: MAX_VIEW_BINS,
        genes: chartParts(view.chart).genes ?? "most altered",
    };
    const inputs = {
        marks,
        trees: { x: renderTable(trees.x), y: renderTable(trees.y) },
        track: renderTable(track),
        alterations,
        file: { places: shown.value, groups: (column: string) => fileGroups(table, column) },
    };
    const estimate = view.chart.type === "km" && view.chart.event !== undefined ? kmEstimate(view.chart, table, shown.value) : undefined;
    if (estimate?.isErr() === true) return err(estimate.error);
    const estimated = estimate?._unsafeUnwrap();
    const statistics = viewStatistics(view.chart, table, shown.value);
    if (statistics.isErr()) return err(statistics.error);
    const calculated = statistics.value;
    const rows = calculated?.rows ?? estimated?.rows ?? aggregated?.rows ?? chartRows(table, shown.value);
    let columns: readonly string[] | undefined;
    let block = blockOf(view);
    if (calculated !== undefined) {
        block = statisticBlock(view, block, calculated);
        columns = Object.values(calculated.encoding);
    } else if (estimated !== undefined) {
        block = estimatedBlock(view, block, estimated);
    } else {
        if (aggregated !== undefined) {
            block = {
                ...block,
                encoding: { ...block.encoding, [aggregated.value]: aggregated.column },
                binding: {
                    ...block.binding,
                    columnLabels: { ...block.binding.columnLabels, [aggregated.column]: view.chart.type === "normalized-bar" ? "Share" : "Count" },
                },
            };
        }
        block = rankBars(view, table, block, rows);
        columns = aggregated?.columns ?? chartColumns(view.chart);
    }
    const roc = calculated?.facts;
    const calculatedStatistics = roc?.kind === "roc" ? [{ label: "AUC", value: roc.auc, text: statisticText(roc.auc, "AUC") }] : undefined;
    const derived = deriveChart(block, rows, columns, { ...inputs, calculatedStatistics });
    if (derived.isErr()) return err(derived.error.detail);
    const texts = textFault(view, table);
    if (texts !== undefined) return err(texts);
    const seriesOfMarks = derived.value.seriesRows;
    const places = calculated?.places;
    const seriesRowsOfView =
        aggregated !== undefined
            ? seriesOfMarks.map((row) => countedMarkRows(row, aggregated.places))
            : places === undefined
              ? seriesOfMarks
              : seriesOfMarks.map((row) => statisticSourceRows(row, places));
    // The name of the rows with no group is a name of the chart, and no value of the column.
    const noGroup = estimated?.noGroup ?? aggregated?.noGroup;
    const statedGroups = derived.value.statedGroups.map((name) => (name !== undefined && name === noGroup ? null : name));
    const looked = drawSettings(
        { ...derived.value, statedGroups, seriesRows: seriesRowsOfView },
        { view, table, shown: shown.value, tests: tests.value, size },
    );
    if (looked.isErr()) return err(looked.error);
    const { option, seriesRows, seriesGroups, names, leftOut, offLogAxis } = looked.value;
    const { groups, cut } = derived.value;
    const facts: ViewFacts = {
        rows: counted,
        groups: [...(estimated?.groups ?? groups ?? groupsOf(view, table, shown.value))]
            .sort((a, b) => b.rows - a.rows)
            .slice(0, MAX_FACT_GROUPS)
            .map(({ name, rows }) => ({ name: shortText(name), rows })),
        names: [...new Set([...names, ...namesOf(option, view, table, shown.value)])].slice(0, MAX_FACT_NAMES).map((name) => shortText(name)),
        cut,
        leftOut,
        offLogAxis: offLogAxis === 0 ? undefined : offLogAxis,
        counted: aggregated?.facts,
        estimate: estimated?.facts,
        statistics: calculated?.facts,
        overlap: overlapOf(view.chart, rows),
    };
    return ok({
        ...derived.value,
        option: paintedOnce(option, view, seriesRows),
        seriesRows,
        seriesGroups,
        shown: shown.value,
        facts,
        countedMarks: aggregated?.rows.length,
    });
}

function overlapOf(chart: ChartView["chart"], rows: readonly ChartRow[]): ViewFacts["overlap"] {
    if (chart.type !== "upset") return undefined;
    // The figure drew these rows, thus the summary refuses none.
    const { sets, intersections } = upsetSummary(rows, chart.x, chart.group)._unsafeUnwrap();
    const sizeOf = (some: typeof intersections): number => some.reduce((sum, { size }) => sum + size, 0);
    const shared = intersections.filter(({ members }) => members.length > 1);
    return {
        elements: sizeOf(intersections),
        shared: sizeOf(shared),
        intersections: intersections.length,
        largestShared: shared
            .slice(0, MAX_FACT_INTERSECTIONS)
            .map(({ members, size }) => ({ sets: members.map((place) => shortText(sets[place]?.name ?? "")), elements: size })),
    };
}

function statisticBlock(view: ChartView, block: ViewBlock, { encoding, facts }: CalculatedChart): ViewBlock {
    let columnLabels = block.binding.columnLabels;
    if (facts.kind === "roc") {
        columnLabels = { fpr: "False positive rate", tpr: "True positive rate" };
    } else if (view.chart.type === "line") {
        const source = view.chart.y;
        columnLabels = { ...columnLabels, [encoding.y]: `Mean of ${declaredForColumn(columnLabels, source) ?? source}` };
    } else {
        columnLabels = undefined;
    }
    return { ...block, encoding, binding: { ...block.binding, columnLabels } };
}

/**
 * The option with each large layer of points as one path. A path fills each pixel one time, and single points add up where
 * they lie together. Thus the picture of the agent and the plot of the app need one rule for the same shades.
 */
function paintedOnce(option: EchartOption, { chart }: ChartView, seriesRows: DerivedChart["seriesRows"]): EchartOption {
    const points = seriesRows.reduce((sum, rows) => sum + (rows instanceof Uint32Array ? rows.length : 0), 0);
    // A path draws a square for each point. The layers of a map are slices of one cloud, thus all of them draw as paths or
    // none does. In a crowd each layer is a path, because an element for each point fills the memory of the runtime.
    const isOneCloud = points > SCATTER_CROWD_ROWS || (chart.type === "embedding" && points >= LARGE_SCATTER_THRESHOLD);
    return onePathLayers(option, isOneCloud ? 1 : LARGE_SCATTER_THRESHOLD);
}

/**
 * The reason why a role of numbers draws nothing, or `undefined`: its column holds only texts. Some builders say it
 * themselves, with a more exact reason.
 */
function textFault({ chart }: ChartView, { columns }: ViewTable): string | undefined {
    const { type, encoding } = chartParts(chart);
    for (const [role, { kind }] of rolesOf(type)) {
        const name = encoding[role];
        if ((kind !== "number" && kind !== "pValue" && kind !== "survival") || typeof name !== "string") continue;
        const column = columns.get(name);
        if (column?.kind !== "text" || column.values.some((cell) => cell !== undefined && toNumber(cell) !== null)) continue;
        const wanted = kind === "pValue" ? "p values from 0 to 1" : "numbers";
        return `\`${role}\` of a ${type} takes ${wanted}, and the column ${shortText(name, 80)} holds no number; nothing was drawn`;
    }
    return undefined;
}

/** The reason why the rows give no marks, or `undefined`. */
function markFault(view: ChartView, table: ViewTable, shown: readonly number[]): string | undefined {
    const { chart } = view;
    if (chart.type === "histogram" && chart.group !== undefined) {
        const column = table.columns.get(chart.group);
        const hasBlank = column !== undefined && shown.some((index) => cellOf(column, index) === undefined);
        const count = groupsOf(view, table, shown).length + (hasBlank ? 1 : 0);
        if (count <= MAX_HISTOGRAM_GROUPS) return undefined;
        return `the column ${shortText(chart.group, 80)} has ${String(count)} groups, and a histogram takes ${String(MAX_HISTOGRAM_GROUPS)} at most; nothing was drawn`;
    }
    if (chart.type !== "bar" || chart.low === undefined) return undefined;
    const [x, y, group] = [chart.x, chart.y, chart.group].map((name) => (name === undefined ? undefined : table.columns.get(name)));
    const counts = new Map<string, { readonly name: string; rows: number }>();
    for (const index of shown) {
        if (x === undefined || y === undefined || toNumber(cellOf(y, index)) === null) continue;
        const cells = [x, group].map((column) => (column === undefined ? undefined : cellOf(column, index)));
        const key = JSON.stringify(cells.map((cell) => cell ?? null));
        const bar = counts.get(key) ?? {
            name: cells.flatMap((cell) => (cell === undefined ? [] : [`"${shortText(String(cell), 80)}"`])).join(" of "),
            rows: 0,
        };
        bar.rows += 1;
        counts.set(key, bar);
    }
    const repeated = [...counts.values()].find(({ rows }) => rows > 1);
    if (repeated === undefined) return undefined;
    return `the bar ${repeated.name} has ${String(repeated.rows)} rows, and \`low\` and \`high\` are for one row for each bar; leave them out for the mean with its standard deviation; nothing was drawn`;
}

type ViewBlock = ChartBlock & { readonly chartType: string };

/** The block of a calculated curve. Its columns are no columns of the file, and only its time has the name of one. */
function estimatedBlock(view: ChartView, block: ViewBlock, { time, encoding }: KmEstimate): ViewBlock {
    const label = view.columnNames.find(({ column }) => column === time)?.name ?? time;
    return { ...block, binding: { ...block.binding, columnLabels: { time: label } }, encoding };
}

function blockOf({ chart, source, columnNames }: ChartView): ViewBlock {
    const { type, trees, thresholds, encoding, track, orientation } = chartParts(chart);
    const bound = <File extends { readonly dataPath: string }>(
        file: File | undefined,
    ): (Omit<File, "dataPath"> & { binding: ArtifactTableReference }) | undefined => {
        if (file === undefined) return undefined;
        const { dataPath, ...columns } = file;
        return { binding: unpinned(dataPath), ...columns };
    };
    return {
        kind: "chart",
        id: "figure",
        binding: { ...unpinned(source.path), columnLabels: Object.fromEntries(columnNames.map(({ column, name }) => [column, name])) },
        chartType: type,
        encoding,
        orientation,
        thresholds,
        trees: trees && { x: bound(trees.x), y: bound(trees.y) },
        track: bound(track),
    };
}

/** The order of texts in the table of an app, where `Day 2` comes before `Day 10`. */
const TEXT_ORDER = new Intl.Collator("en", { numeric: true });

/** The order of two cells of one column. All cells of a column are numbers, or all are texts. */
function compareCells(a: Cell, b: Cell): number {
    if (typeof a === "number" && typeof b === "number") return Number(a > b) - Number(a < b);
    return TEXT_ORDER.compare(String(a), String(b));
}

/**
 * The block whose bars take the sort of the view: a bar stands where the first of the rows that it draws stands. The rows
 * keep the order of the file, because the colors of the groups and the places of the marks read it, and each one gets the
 * rank of its bar. A key that the chart does not read orders nothing, because an app loads only the columns of the chart.
 */
function rankBars({ chart, look, table: { sort } }: ChartView, { columns }: ViewTable, block: ViewBlock, rows: readonly ChartRow[]): ViewBlock {
    const named = chartColumns(chart);
    const keys = sort.filter(({ column }) => named.includes(column));
    if (chart.type !== "bar" || keys.length === 0) return block;
    const { x, y, group } = chart;
    const compare = (a: ChartRow, b: ChartRow): number => {
        for (const { column, descending } of keys) {
            const [left, right] = [a[column], b[column]];
            if (left === undefined && right === undefined) continue;
            if (left === undefined || right === undefined) return left === undefined ? 1 : -1;
            const order = compareCells(left, right);
            if (order !== 0) return descending ? -order : order;
        }
        return 0;
    };
    const hides = groupHider(look.hiddenGroups);
    const firsts = new Map<Cell | undefined, ChartRow>();
    for (const row of rows) {
        const cell = group === undefined ? undefined : row[group];
        if ((y !== undefined && toNumber(row[y]) === null) || (group !== undefined && hides(cell === undefined ? null : String(cell)))) continue;
        const first = firsts.get(row[x]);
        if (first !== undefined && compare(row, first) >= 0) continue;
        // A key that comes again keeps its old place in a map, and two bars that tie stand in the order of these rows.
        firsts.delete(row[x]);
        firsts.set(row[x], row);
    }
    const ranks = new Map([...firsts].sort(([, a], [, b]) => compare(a, b)).map(([category], place) => [category, firsts.size - place]));
    // A name of a column would hide its cells, or stand in for a column that the file lacks.
    const taken = new Set([...columns.keys(), ...named]);
    let rank = "bar rank";
    while (taken.has(rank)) rank += "+";
    for (const row of rows) row[rank] = ranks.get(row[x]) ?? 0;
    // The ranks go down, thus a category with no bar, and then the rows with no category, come last.
    return { ...block, encoding: { ...block.encoding, x: { column: x, orderBy: rank, order: "desc" } } };
}

/** A chat figure pins no file. The derivation reads only the names of the columns from the binding. */
function unpinned(path: string): ArtifactTableReference {
    return { kind: "artifact-table", path, hash: "none:0" };
}

function renderTable(table: ViewTable | undefined): RenderTrack | undefined {
    if (table === undefined) return undefined;
    return {
        rows: chartRows(table, allRows(table)),
        columns: [...table.columns.keys()],
    };
}

/** The rows of each value of the group column. A chart with no such column has no groups. */
function groupsOf({ chart }: ChartView, { columns }: ViewTable, shown: readonly number[]): ChartGroup[] {
    const column = "group" in chart && chart.group !== undefined ? columns.get(chart.group) : undefined;
    if (column === undefined) return [];
    const counts = new Map<string, number>();
    for (const index of shown) {
        const value = cellOf(column, index);
        if (value !== undefined) counts.set(String(value), (counts.get(String(value)) ?? 0) + 1);
    }
    return [...counts].map(([name, rows]) => ({ name, rows }));
}

/** Each value of a column of the file, also one with no row: the categories of the column, then the first appearance. */
function fileGroups({ columns, rowCount }: ViewTable, name: string): string[] | undefined {
    const column = columns.get(name);
    if (column === undefined) return undefined;
    const values = new Set<string>(column.kind === "text" ? column.categories : undefined);
    for (let index = 0; index < rowCount; index += 1) {
        const value = cellOf(column, index);
        if (value !== undefined) values.add(String(value));
    }
    return [...values];
}

/** The names that the option writes beside the points inside its limits. A label of another thing, for example of a chromosome, is no cell of the label column. */
function namesOf(option: EchartOption, { chart }: ChartView, { columns }: ViewTable, shown: readonly number[]): string[] {
    const column = "label" in chart && chart.label !== undefined ? columns.get(chart.label) : undefined;
    if (column === undefined || !isUnknownArray(option.series)) return [];
    const names = new Set<string>();
    for (const entry of option.series) {
        const series = parseUnknownRecord(entry);
        if (parseUnknownRecord(series?.label)?.show !== true || !isUnknownArray(series?.data)) continue;
        for (const item of series.data) {
            const name = parseUnknownRecord(item)?.name;
            if (typeof name === "string" && isInPlot(option, item)) names.add(name);
        }
    }
    const cells = new Set<string>();
    for (const index of shown) {
        const value = cellOf(column, index);
        if (value !== undefined && names.has(String(value))) cells.add(String(value));
    }
    return [...names].filter((name) => cells.has(name));
}
