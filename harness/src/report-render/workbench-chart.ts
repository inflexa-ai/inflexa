/**
 * The chart of a view for the workbench of an app: the chart that the agent sees, in the form for a live plot.
 *
 * The app draws the legend, the axis titles, the tools, and the hover itself. Thus the option holds none of them, and the
 * result gives what they show. A layer of points is one flat `Float64Array`, because a million point objects take most of
 * the time and the memory between a worker and the chart runtime.
 *
 * The result is plain data and typed arrays, thus a worker can send it. Browser-safe.
 */

import type { Result } from "neverthrow";

import { chartScale, type AxisScale } from "../contracts/view-charts.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { textOf } from "../lib/unknown-text.js";
import type { EchartOption, SeriesRows } from "./chart.js";
import { VOLCANO_EFFECT_THRESHOLD, VOLCANO_P_THRESHOLD } from "./chart-presets.js";
import { SIZED_SERIES_MEMBER } from "./chart-renderers.js";
import { deriveView, type ViewTables } from "./derive-view.js";
import { CHART_PALETTE } from "./design.js";
import { itemPlace, toNumber } from "./figures/common.js";
import { BELOW_RESOLUTION_SYMBOL } from "./figures/dense.js";
import { MA_P_THRESHOLD } from "./figures/ma.js";
import { shortText, type ViewFacts } from "./view-facts.js";
import { sizesWholeText, VIEW_TEXT_PX, type ChartSize } from "./view-look.js";
import { cellOf, chartParts, type ChartView, type ViewTable } from "./view-rows.js";

export type WorkbenchAxis = { readonly title: string | undefined; readonly scale: AxisScale };

export type WorkbenchChart = {
    /** `option.series[i]` draws the rows of `rows[i]`. The name of a series of a group is the name in `facts.groups`. */
    readonly option: EchartOption;
    /**
     * The places in the file of the items of a series, by their `dataIndex`: one place for a point, and a list of places,
     * in ascending order, for an aggregate mark such as a bar, a bin, a box, a whisker, or a counted stem.
     * A series whose items stand for no row has none.
     */
    readonly rows: readonly (SeriesRows | undefined)[];
    /**
     * For a network and a chord, the places in the file of each link, by the `dataIndex` of an event whose `dataType` is
     * `edge`. The `dataIndex` of a `node` belongs to `rows`.
     */
    readonly links: readonly Uint32Array[] | undefined;
    /**
     * For a histogram, the least and the greatest value in each bin, by its `dataIndex`, and `undefined` for an empty bin.
     * A bin does not hold its upper edge, thus a range of its edges can hold a row of the next bin.
     */
    readonly bins: readonly ({ readonly from: number; readonly to: number } | undefined)[] | undefined;
    /** The axes as the view names them: the axis `x` of a horizontal bar holds the categories, and it stands at the left. `zeroAt` is the height of the points whose p value is 0, because `neg_log10` gives them none. */
    readonly axes: { readonly x: WorkbenchAxis; readonly y: WorkbenchAxis & { readonly zeroAt: number | undefined } };
    /** The color of each named series, as the option holds it. `styledColor` gives the color of a theme. */
    readonly colors: ReadonlyMap<string, string>;
    /** The thresholds that a volcano plot or an MA plot draws, also when the view sets none. */
    readonly thresholds: { readonly significance: number; readonly effect?: number } | undefined;
    /** The size of each text of a figure with one text size, in pixels: the app draws it with the theme of this size. The option holds the sizes of each other chart. */
    readonly textPx: number | undefined;
    readonly facts: ViewFacts;
};

/** The chart of a view for a live plot of the given size, because the names have their places for one size. The error is a sentence for the person. */
export function workbenchChart(view: ChartView, tables: ViewTables, size: ChartSize): Result<WorkbenchChart, string> {
    return deriveView(view, tables, size).map(({ option, seriesRows, seriesGroups, links, shown, facts }) => {
        const { legend, tooltip: _tooltip, [SIZED_SERIES_MEMBER]: _sized, xAxis, yAxis, ...rest } = option;
        const [across, up] = chartParts(view.chart).orientation === "horizontal" ? [yAxis, xAxis] : [xAxis, yAxis];
        const colors = new Map<string, string>();
        // The runtime gives one color of the palette to each name in the legend, and two groups can have one name there.
        const taken = new Map<string, unknown>();
        const palette = isUnknownArray(option.color) ? option.color : CHART_PALETTE;
        const hasColorScale = "color" in view.chart && view.chart.color !== undefined;
        let next = 0;
        const layerOf = (entry: Record<string, unknown>, places: SeriesRows, group: string | null | undefined): Record<string, unknown> => {
            const name = group ?? entry.name;
            // A flat list has no names. The head of a lollipop and a point with a label read theirs from the item.
            const readsNames = entry.type === "custom" || parseUnknownRecord(entry.label)?.show === true;
            const drawn = places instanceof Uint32Array && !readsNames ? packed(entry) : entry;
            const layer = { ...drawn, name: typeof name === "string" ? shortText(name) : name };
            if (hasColorScale || hasOwnColors(layer)) return layer;
            const style = parseUnknownRecord(entry.itemStyle);
            // The color of a box is its line, and its fill is the ground.
            const paint = entry.type === "boxplot" ? "borderColor" : "color";
            const legendName = style?.[paint] === undefined && typeof entry.name === "string" ? entry.name : undefined;
            const known = style?.[paint] ?? (legendName === undefined ? undefined : taken.get(legendName));
            // The runtime takes the next color of the palette only for a series that has none.
            const color = known ?? palette[next++ % palette.length];
            if (legendName !== undefined) taken.set(legendName, color);
            // The samples of a group come after its bars, and they draw in the ink.
            if (typeof layer.name === "string" && typeof color === "string" && !colors.has(layer.name)) colors.set(layer.name, color);
            return { ...layer, itemStyle: { ...style, [paint]: color } };
        };
        // Each item of a pie and of a radar is a group, and not a part of one.
        const itemsOf = (entry: Record<string, unknown>, places: SeriesRows, column: string): Record<string, unknown> => {
            const cells = tables.table.columns.get(column);
            const data = isUnknownArray(entry.data) ? entry.data : [];
            return {
                ...entry,
                data: data.map((entry, at) => {
                    const item = parseUnknownRecord(entry) ?? {};
                    const row = places instanceof Uint32Array ? undefined : places[at]?.[0];
                    const cell = cells === undefined || row === undefined ? undefined : cellOf(cells, fileRow(shown, row));
                    const name = shortText(cell === undefined ? textOf(item.name) : String(cell));
                    const style = parseUnknownRecord(item.itemStyle);
                    const legendName = textOf(item.name);
                    const color = style?.color ?? taken.get(legendName) ?? palette[next++ % palette.length];
                    if (style?.color === undefined) taken.set(legendName, color);
                    if (typeof color === "string") colors.set(name, color);
                    return { ...item, name, itemStyle: { ...style, color } };
                }),
            };
        };
        const seriesOf = (entry: unknown, index: number): unknown => {
            const { tooltip: _hover, ...fields } = parseUnknownRecord(entry) ?? {};
            const places = seriesRows[index];
            if (view.chart.type === "heatmap") return fields;
            if (places !== undefined && (view.chart.type === "pie" || view.chart.type === "radar")) return itemsOf(fields, places, view.chart.group);
            if (view.chart.type === "network" || view.chart.type === "chord") {
                const isChord = view.chart.type === "chord";
                const named = isChord ? fields.data : fields.categories;
                const entries = (isUnknownArray(named) ? named : []).map((entry) => {
                    const { group, ...item } = parseUnknownRecord(entry) ?? {};
                    const color = parseUnknownRecord(item.itemStyle)?.color;
                    // The facts cut the name of a group, and they hold no name of a sector.
                    const name = isChord ? textOf(item.name) : shortText(textOf(group));
                    if (typeof color === "string") colors.set(name, color);
                    return { ...item, name };
                });
                return isChord ? fields : { ...fields, categories: entries };
            }
            if (view.chart.type === "oncoprint" && inLegend.has(fields.name)) {
                const color = parseUnknownRecord(fields.itemStyle)?.color;
                // The classes come before the values of the tracks.
                if (typeof fields.name === "string" && typeof color === "string" && !colors.has(fields.name)) colors.set(fields.name, color);
            }
            return places === undefined ? fields : layerOf(fields, places, seriesGroups[index]);
        };
        const legendNames = parseUnknownRecord(legend)?.data;
        const inLegend = new Set<unknown>(isUnknownArray(legendNames) ? legendNames.map((entry) => parseUnknownRecord(entry)?.name ?? entry) : []);
        const rows = seriesRows.map((places) => inFile(places, shown));
        const series = isUnknownArray(option.series) ? option.series : [];
        return {
            option: {
                ...rest,
                xAxis: untitled(xAxis),
                yAxis: untitled(yAxis),
                series: series.map(seriesOf),
            },
            rows,
            links: links?.map((list) => list.map((place) => fileRow(shown, place))),
            bins: view.chart.type === "histogram" ? binRanges(rows, tables.table, view.chart.x) : undefined,
            axes: {
                x: { title: titleOf(across), scale: scaleOf(across, view.chart, "x") },
                y: {
                    title: titleOf(up),
                    scale: scaleOf(up, view.chart, "y"),
                    zeroAt: chartScale(view.chart.type, "y") === "neg_log10" ? zeroHeight(series) : undefined,
                },
            },
            colors,
            thresholds: thresholdsOf(view),
            textPx: sizesWholeText(view.chart.type) ? VIEW_TEXT_PX[view.look.textSize ?? "medium"] : undefined,
            facts,
        };
    });
}

/** The rows of a series by their places in the file. The rows of a view keep the order of the file, thus a list stays in order. */
function inFile(places: SeriesRows | undefined, shown: readonly number[]): SeriesRows | undefined {
    const one = (place: number): number => fileRow(shown, place);
    return places instanceof Uint32Array ? places.map(one) : places?.map((list) => list.map(one));
}

function binRanges(rows: WorkbenchChart["rows"], { columns }: ViewTable, name: string): NonNullable<WorkbenchChart["bins"]> {
    const column = columns.get(name);
    const ranges: ({ from: number; to: number } | undefined)[] = [];
    for (const bins of rows) {
        if (bins === undefined || bins instanceof Uint32Array) continue;
        for (const [bin, places] of bins.entries()) {
            let range = ranges[bin];
            for (const place of places) {
                const value = column === undefined ? null : toNumber(cellOf(column, place));
                if (value === null) continue;
                range = range === undefined ? { from: value, to: value } : { from: Math.min(range.from, value), to: Math.max(range.to, value) };
            }
            ranges[bin] = range;
        }
    }
    return ranges;
}

function fileRow(shown: readonly number[], place: number): number {
    const row = shown[place];
    if (row === undefined) throw new Error(`the chart draws the row ${String(place)}, and the view shows ${String(shown.length)} rows`);
    return row;
}

/** A layer can color each point itself, for example the p values of 0 of a Manhattan plot by their chromosome. */
function hasOwnColors({ data }: Record<string, unknown>): boolean {
    return isUnknownArray(data) && data.some((item) => parseUnknownRecord(parseUnknownRecord(item)?.itemStyle)?.color !== undefined);
}

function thresholdsOf({ chart }: ChartView): WorkbenchChart["thresholds"] {
    if (chart.type === "volcano") return chart.thresholds ?? { significance: VOLCANO_P_THRESHOLD, effect: VOLCANO_EFFECT_THRESHOLD };
    if (chart.type === "ma") return chart.thresholds ?? { significance: MA_P_THRESHOLD };
    return undefined;
}

/** The type of the chart can set the scale, and the view can make a straight axis a log axis. */
function scaleOf(axis: unknown, chart: ChartView["chart"], name: "x" | "y"): AxisScale {
    const ofType = chartScale(chart.type, name);
    return ofType === "linear" && parseUnknownRecord(axis)?.type === "log" ? "log" : ofType;
}

/** A layer whose points are all plain pairs of numbers, as one flat list. Another layer stays as it is. */
function packed(series: Record<string, unknown>): Record<string, unknown> {
    if (!isUnknownArray(series.data)) return series;
    const flat = new Float64Array(series.data.length * 2);
    for (const [index, item] of series.data.entries()) {
        const pair = plainPair(item);
        if (pair?.length !== 2 || typeof pair[0] !== "number" || typeof pair[1] !== "number") return series;
        flat[2 * index] = pair[0];
        flat[2 * index + 1] = pair[1];
    }
    // The runtime reads a flat list only with its dimensions.
    return {
        ...series,
        data: flat,
        dimensions: ["x", "y"],
    };
}

/** The place of a point that has only a place, or a place and a name. */
function plainPair(item: unknown): readonly unknown[] | undefined {
    if (isUnknownArray(item)) return item;
    const { value, name: _name, ...look } = parseUnknownRecord(item) ?? {};
    return isUnknownArray(value) && Object.keys(look).length === 0 ? value : undefined;
}

function zeroHeight(series: readonly unknown[]): number | undefined {
    for (const entry of series.map(parseUnknownRecord)) {
        // The series of a hidden group has no point.
        const first = entry?.symbol === BELOW_RESOLUTION_SYMBOL && isUnknownArray(entry.data) ? entry.data[0] : undefined;
        const height = itemPlace(first)?.[1];
        if (height !== undefined) return height;
    }
    return undefined;
}

/** The first axis belongs to the main plot of a figure. The others keep their titles, because only the option can place them. */
function untitled(axis: unknown): unknown {
    if (isUnknownArray(axis)) return axis.map((entry, index) => (index === 0 ? untitled(entry) : entry));
    const fields = parseUnknownRecord(axis);
    return fields === undefined ? axis : { ...fields, name: undefined };
}

function titleOf(axis: unknown): string | undefined {
    const name = parseUnknownRecord(isUnknownArray(axis) ? axis[0] : axis)?.name;
    return typeof name === "string" ? name : undefined;
}
