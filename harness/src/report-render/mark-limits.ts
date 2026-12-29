/** The most marks that the picture of a chart holds, for each type whose rows are one mark each. */

import type { ViewChartType } from "../contracts/view.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { INTERVAL_RENDERER } from "./chart-renderers.js";
import type { EchartOption } from "./chart.js";
import { seriesOf } from "./figures/dense.js";
import { MOST_SIDE } from "./matrix-image.js";

/** What a person or an agent can do about a chart with too many marks. */
export const FEWER_MARKS = "nothing was drawn, and you did not see a picture; add a filter, keep the top rows in a smaller table, or show the table itself";

/**
 * Measured in the memory of a decode worker, with names of 40 characters and each optional column: each count draws in at most 6 s,
 * and two to three times as many pass the memory. A type that is not here counts its rows, thins its points, or has a limit of its own.
 */
const MARK_LIMITS: Partial<Record<ViewChartType, { readonly chart: string; readonly marks: string; readonly most: number }>> = {
    bar: { chart: "bar chart", marks: "bars", most: 30_000 },
    "stacked-bar": { chart: "stacked bar chart", marks: "parts", most: 30_000 },
    "normalized-bar": { chart: "normalized bar chart", marks: "parts", most: 30_000 },
    waterfall: { chart: "waterfall plot", marks: "bars", most: 30_000 },
    dotplot: { chart: "dot plot", marks: "dots", most: 7_500 },
    lollipop: { chart: "lollipop plot", marks: "mutations", most: 20_000 },
    swimmer: { chart: "swimmer plot", marks: "periods and events", most: 10_000 },
    sankey: { chart: "Sankey diagram", marks: "flows", most: 5_000 },
    pie: { chart: "pie", marks: "slices", most: 5_000 },
    radar: { chart: "radar chart", marks: "corners", most: 5_000 },
    forest: { chart: "forest plot", marks: "terms", most: 3_000 },
};

/** An error bar draws three lines. */
const ERROR_BARS = { chart: "bar chart", marks: "bars with an error bar", most: 10_000 };

/** Each group is one series or more, with its entry in the legend. Measured as the marks. */
const MOST_GROUPS = 1_000;

/** The sentence for a chart with more marks than its picture holds, or `undefined`. `rows` and `groups` are the counts of the rows and of the groups that the chart draws. */
export function tooManyMarks(type: ViewChartType, option: EchartOption, rows: number, groups: number): string | undefined {
    // A group whose values are all empty draws no row, and its series is still there.
    const series = Math.max(groups, new Set(seriesOf(option).map(({ name }) => name)).size);
    if (series > MOST_GROUPS) return sentence("chart", series, "groups", MOST_GROUPS);
    const side = type === "heatmap" ? longestAxis(option) : 0;
    if (side > MOST_SIDE) return sentence("heatmap", side, "rows or columns", MOST_SIDE);
    const limit = type === "bar" && seriesOf(option).some(({ renderItem }) => renderItem === INTERVAL_RENDERER) ? ERROR_BARS : MARK_LIMITS[type];
    if (limit === undefined) return undefined;
    const marks = type === "bar" ? barCount(option) : type === "radar" ? cornerCount(option) : rows;
    return marks <= limit.most ? undefined : sentence(limit.chart, marks, limit.marks, limit.most);
}

function sentence(chart: string, count: number, marks: string, most: number): string {
    return `the ${chart} has ${count.toLocaleString("en-US")} ${marks}, and a picture shows at most ${most.toLocaleString("en-US")}; ${FEWER_MARKS}`;
}

function longestAxis({ xAxis, yAxis }: EchartOption): number {
    const axes = [xAxis, yAxis].flatMap((axis) => (isUnknownArray(axis) ? axis : [axis]));
    return axes.reduce<number>((longest, axis) => {
        const names = parseUnknownRecord(axis)?.data;
        return Math.max(longest, isUnknownArray(names) ? names.length : 0);
    }, 0);
}

/** The bars of a chart whose bar can be the mean of many rows. */
function barCount(option: EchartOption): number {
    return seriesOf(option).reduce((count, { type, data }) => count + (type === "bar" && isUnknownArray(data) ? data.length : 0), 0);
}

/** The corners of each polygon. The runtime gives a place also to a corner with no value. */
function cornerCount(option: EchartOption): number {
    const polygons = seriesOf(option).flatMap(({ data }) => (isUnknownArray(data) ? data : []));
    return polygons.reduce<number>((count, polygon) => {
        const value = parseUnknownRecord(polygon)?.value;
        return count + (isUnknownArray(value) ? value.length : 0);
    }, 0);
}
