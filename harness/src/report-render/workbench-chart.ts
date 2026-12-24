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

import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { EchartOption } from "./chart.js";
import { VOLCANO_EFFECT_THRESHOLD, VOLCANO_P_THRESHOLD } from "./chart-presets.js";
import { SIZED_SERIES_MEMBER } from "./chart-renderers.js";
import { deriveView, type ViewTables } from "./derive-view.js";
import { CHART_PALETTE } from "./design.js";
import type { ChartGroup } from "./figures/common.js";
import { BELOW_RESOLUTION_SYMBOL, countText } from "./figures/dense.js";
import { MA_P_THRESHOLD } from "./figures/ma.js";
import { shortText, type ViewFacts } from "./view-facts.js";
import { chartScale, type AxisScale, type ChartView } from "./view-rows.js";

/** The point count from which the chart runtime draws a layer as one path. */
const LARGE_THRESHOLD = 2_000;

export type WorkbenchAxis = { readonly title: string | undefined; readonly scale: AxisScale };

export type WorkbenchChart = {
    /** `option.series[i]` holds the points of `rows[i]`. The name of a series of a group is the name in `facts.groups`. */
    readonly option: EchartOption;
    /** The place in the file of each point of a series, by its `dataIndex`. A series whose items are not single rows has none. */
    readonly rows: readonly (Uint32Array | undefined)[];
    /** `zeroAt` is the height of the points whose p value is 0, because `neg_log10` gives them none. */
    readonly axes: { readonly x: WorkbenchAxis; readonly y: WorkbenchAxis & { readonly zeroAt: number | undefined } };
    /** The color of each named series, as the option holds it. `styledColor` gives the color of a theme. */
    readonly colors: ReadonlyMap<string, string>;
    /** The thresholds that a volcano plot or an MA plot draws, also when the view sets none. */
    readonly thresholds: { readonly significance: number; readonly effect?: number } | undefined;
    readonly facts: ViewFacts;
};

/** The chart of a view for a live plot. The error is a sentence for the person. */
export function workbenchChart(view: ChartView, tables: ViewTables): Result<WorkbenchChart, string> {
    return deriveView(view, tables).map(({ option, seriesRows, shown, facts, groups = [] }) => {
        const { legend: _legend, tooltip: _tooltip, [SIZED_SERIES_MEMBER]: _sized, xAxis, yAxis, ...rest } = option;
        const hasScale = option.visualMap !== undefined;
        const colors = new Map<string, string>();
        const palette = isUnknownArray(option.color) ? option.color : CHART_PALETTE;
        const layerOf = (entry: unknown): unknown => {
            const series = parseUnknownRecord(entry);
            if (series === undefined) return entry;
            const name = plainName(series.name, groups);
            const style = parseUnknownRecord(series.itemStyle);
            const color = style?.color ?? (typeof name === "string" ? colors.get(name) : undefined) ?? palette[colors.size % palette.length];
            if (typeof name === "string" && typeof color === "string") colors.set(name, color);
            return hasScale ? { ...series, name } : { ...packed(series), name, itemStyle: { ...style, color } };
        };
        const series = isUnknownArray(option.series) ? option.series : [];
        return {
            option: {
                ...rest,
                xAxis: untitled(xAxis),
                yAxis: untitled(yAxis),
                series: series.map((entry, index) => (seriesRows[index] === undefined ? entry : layerOf(entry))),
            },
            rows: seriesRows.map((places) => places?.map((place) => shown[place] ?? 0)),
            axes: {
                x: { title: titleOf(xAxis), scale: chartScale(view.chart, "x") },
                y: { title: titleOf(yAxis), scale: chartScale(view.chart, "y"), zeroAt: zeroHeight(series) },
            },
            colors,
            thresholds: thresholdsOf(view),
            facts,
        };
    });
}

function thresholdsOf({ chart }: ChartView): WorkbenchChart["thresholds"] {
    if (chart.type === "volcano") return chart.thresholds ?? { significance: VOLCANO_P_THRESHOLD, effect: VOLCANO_EFFECT_THRESHOLD };
    if (chart.type === "ma") return chart.thresholds ?? { significance: MA_P_THRESHOLD };
    return undefined;
}

/** The name of a group as the facts have it. A figure writes the count of the group into the name of its series. */
function plainName(name: unknown, groups: readonly ChartGroup[]): unknown {
    const plain = groups.find((group) => name === `${group.name} (${countText(group.rows)})`)?.name ?? name;
    return typeof plain === "string" ? shortText(plain) : plain;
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
    return { ...series, data: flat, dimensions: ["x", "y"], large: true, largeThreshold: LARGE_THRESHOLD };
}

/** The place of a point that has only a place, or a place and a name. */
function plainPair(item: unknown): readonly unknown[] | undefined {
    if (isUnknownArray(item)) return item;
    const { value, name: _name, ...look } = parseUnknownRecord(item) ?? {};
    return isUnknownArray(value) && Object.keys(look).length === 0 ? value : undefined;
}

function zeroHeight(series: readonly unknown[]): number | undefined {
    const zeros = series.map(parseUnknownRecord).find((entry) => entry?.symbol === BELOW_RESOLUTION_SYMBOL);
    const height = isUnknownArray(zeros?.data) ? plainOrStyledPair(zeros.data[0])?.[1] : undefined;
    return typeof height === "number" ? height : undefined;
}

function plainOrStyledPair(item: unknown): readonly unknown[] | undefined {
    const pair = parseUnknownRecord(item)?.value ?? item;
    return isUnknownArray(pair) ? pair : undefined;
}

function untitled(axis: unknown): unknown {
    const fields = parseUnknownRecord(axis);
    return fields === undefined ? axis : { ...fields, name: undefined };
}

function titleOf(axis: unknown): string | undefined {
    const name = parseUnknownRecord(axis)?.name;
    return typeof name === "string" ? name : undefined;
}
