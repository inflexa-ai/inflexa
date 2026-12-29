/**
 * The chart of a view of a table, with its facts: the one derivation for the picture of the agent and for the plot of the
 * workbench, thus both show the same rows, names, and counts.
 *
 * Browser-safe.
 */

import { err, ok, type Result } from "neverthrow";

import type { ChartBlock } from "../contracts/report-blocks.js";
import type { ArtifactTableReference } from "../contracts/report-reference.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { onePathLayers } from "./chart-export.js";
import { deriveChart, LARGE_SCATTER_THRESHOLD, type DerivedChart, type EchartOption, type MarkSettings } from "./chart.js";
import { SCATTER_CROWD_ROWS } from "./design.js";
import { toNumber, type ChartGroup } from "./figures/common.js";
import { groupTests } from "./p-brackets.js";
import type { RenderTrack } from "./types.js";
import { MAX_FACT_GROUPS, MAX_FACT_NAMES, shortText, type ViewFacts } from "./view-facts.js";
import { drawSettings, type ChartSize, type LookedChart } from "./view-look.js";
import { cellOf, chartColumns, chartParts, chartRows, shownRows, type ChartView, type ViewTable } from "./view-rows.js";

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

/** `shown` is the place in the file of each row of the chart. */
export type DerivedView = DerivedChart & Pick<LookedChart, "seriesGroups"> & { readonly shown: readonly number[]; readonly facts: ViewFacts };

/** A bin of a chart of the page is about 3 pixels wide at this count. One far value can ask for many more. */
const MAX_VIEW_BINS = 200;

/** Each group of a histogram holds each bin. */
const MAX_HISTOGRAM_GROUPS = 500;

/** Derive the chart of a view from its tables. `size` is the size of the chart in an app, and the page has its own. The error is a sentence for the reader of a refusal. */
export function deriveView(view: ChartView, { table, trees, tests: testTable, track }: ViewTables, size?: ChartSize): Result<DerivedView, string> {
    const shown = shownRows(view, table);
    if (shown.isErr()) return err(shown.error);
    if (shown.value.length === 0) return err(`no row passes the filters of the view, and the file has ${String(table.rowCount)} rows; nothing was drawn`);

    const fault = markFault(view, table, shown.value);
    if (fault !== undefined) return err(fault);
    const tests = groupTests(view, testTable);
    if (tests.isErr()) return err(tests.error);

    const marks: MarkSettings = {
        means: true,
        samples: view.look.samples,
        arrangement: chartParts(view.chart).arrangement ?? "stacked",
        donut: chartParts(view.chart).donut ?? false,
        maxBins: MAX_VIEW_BINS,
    };
    const inputs = {
        marks,
        trees: { x: renderTable(trees.x), y: renderTable(trees.y) },
        track: renderTable(track),
        file: { places: shown.value, groups: (column: string) => fileGroups(table, column) },
    };
    const derived = deriveChart(blockOf(view), chartRows(table, shown.value), chartColumns(view.chart), inputs);
    if (derived.isErr()) return err(derived.error.detail);
    const looked = drawSettings(derived.value, { view, table, shown: shown.value, tests: tests.value, size });
    if (looked.isErr()) return err(looked.error);
    const { option, seriesRows, seriesGroups, names, leftOut } = looked.value;
    const { groups, cut } = derived.value;
    const facts: ViewFacts = {
        rows: { file: table.rowCount, shown: shown.value.length },
        groups: [...(groups ?? groupsOf(view, table, shown.value))]
            .sort((a, b) => b.rows - a.rows)
            .slice(0, MAX_FACT_GROUPS)
            .map(({ name, rows }) => ({ name: shortText(name), rows })),
        names: [...new Set(names ?? namesOf(option, view, table, shown.value))].slice(0, MAX_FACT_NAMES).map((name) => shortText(name)),
        cut,
        leftOut,
    };
    return ok({ ...derived.value, option: paintedOnce(option, view, seriesRows), seriesRows, seriesGroups, shown: shown.value, facts });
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

function blockOf({ chart, source, columnNames }: ChartView): ChartBlock & { readonly chartType: string } {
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

const allRows = ({ rowCount }: ViewTable): number[] => Array.from({ length: rowCount }, (_, index) => index);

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

/** The names that the option writes beside its points. A label of another thing, for example of a chromosome, is no cell of the label column. */
function namesOf(option: EchartOption, { chart }: ChartView, { columns }: ViewTable, shown: readonly number[]): string[] {
    const column = "label" in chart && chart.label !== undefined ? columns.get(chart.label) : undefined;
    if (column === undefined || !isUnknownArray(option.series)) return [];
    const names = new Set<string>();
    for (const entry of option.series) {
        const series = parseUnknownRecord(entry);
        if (parseUnknownRecord(series?.label)?.show !== true || !isUnknownArray(series?.data)) continue;
        for (const item of series.data) {
            const name = parseUnknownRecord(item)?.name;
            if (typeof name === "string") names.add(name);
        }
    }
    const cells = new Set<string>();
    for (const index of shown) {
        const value = cellOf(column, index);
        if (value !== undefined && names.has(String(value))) cells.add(String(value));
    }
    return [...names].filter((name) => cells.has(name));
}
