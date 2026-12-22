/** The tooltips of the live charts in the HTML file. The chart runtime writes a tooltip as HTML. */

import type { ECharts } from "echarts";

import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { textOf } from "../lib/unknown-text.js";
import type { EchartOption } from "./chart.js";
import { chartNumberText, finiteValue, formatTableCell } from "./number-format.js";
import type { ChartData } from "./page-data.js";

const LINE_BREAK = "<br/>";

/**
 * The data of one chart. The runtime escapes each name that it puts into the template of a tooltip, and it takes the
 * template itself as HTML. Thus a template keeps its line breaks, and each other markup of it becomes text.
 */
export function chartDataOf(text: string): ChartData {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the page and its script ship as one file, thus no schema checks the block again
    const data: unknown = JSON.parse(text, (key, value: unknown) => {
        const tooltip = key === "tooltip" ? parseUnknownRecord(value) : undefined;
        if (typeof tooltip?.formatter !== "string") return value;
        return { ...tooltip, formatter: tooltip.formatter.split(LINE_BREAK).map(escapeHtml).join(LINE_BREAK) };
    });
    // SAFETY: `report-page.tsx` writes each data block from a `ChartData`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page and its script ship as one file
    return data as ChartData;
}

function escapeHtml(text: string): string {
    return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** The tooltip of an option that states none. */
export function defaultTooltip(option: Readonly<EchartOption>, chart: ECharts): EchartOption {
    const valueFormatter = (value: unknown): string => (typeof value === "number" ? numberText(value) : textOf(value));
    const lines = linesOf(option);
    // A line draws no symbol to point at, thus a chart that holds a line reads the place on its axis.
    if (lines.length === 0) return { trigger: "item", valueFormatter };
    if (lines.some(({ axis }) => axis.type === "category")) return { trigger: "axis", valueFormatter };
    let selected: Record<string, unknown> = {};
    chart.on("legendselectchanged", (event) => {
        selected = parseUnknownRecord(parseUnknownRecord(event)?.selected) ?? {};
    });
    return {
        trigger: "axis",
        // The runtime snaps the pointer line to the nearest point, and it gives that place. The first line names the place.
        formatter: (params: unknown) => {
            const hovered = parseUnknownRecord(isUnknownArray(params) ? params[0] : params);
            const at = finiteValue(textOf(hovered?.axisValue));
            const shown = lines.filter(({ name, axisIndex }) => axisIndex === hovered?.axisIndex && selected[name] !== false);
            const [first] = shown;
            if (at === null || first === undefined) return "";
            const rows = shown.flatMap(({ name, seriesIndex, step, points }) => {
                const value = valueAt(points, at, step);
                return value === undefined
                    ? []
                    : [row(name === "" ? numberText(value) : `${name}: ${numberText(value)}`, textOf(chart.getVisual({ seriesIndex }, "color")))];
            });
            const title = typeof first.axis.name === "string" ? `${first.axis.name}: ` : "";
            return [row(`${title}${numberText(at)}`), ...rows];
        },
    };
}

type Point = readonly [number, number];

type Line = {
    readonly name: string;
    readonly seriesIndex: number;
    readonly axisIndex: number;
    readonly axis: Record<string, unknown>;
    readonly step: boolean;
    /** In the order of the axis. */
    readonly points: readonly Point[];
};

/** The lines that a reader can hover. A band and a mark are silent. */
function linesOf(option: Readonly<EchartOption>): Line[] {
    const axes = isUnknownArray(option.xAxis) ? option.xAxis : [option.xAxis];
    const series = isUnknownArray(option.series) ? option.series : [];
    return series.flatMap((entry, seriesIndex) => {
        const fields = parseUnknownRecord(entry);
        if (fields?.type !== "line" || fields.silent === true || parseUnknownRecord(fields.tooltip)?.show === false) return [];
        const axisIndex = typeof fields.xAxisIndex === "number" ? fields.xAxisIndex : 0;
        const points = isUnknownArray(fields.data) ? fields.data.flatMap(pointOf).sort(([a], [b]) => a - b) : [];
        const axis = parseUnknownRecord(axes[axisIndex]) ?? {};
        return [{ name: textOf(fields.name), seriesIndex, axisIndex, axis, step: fields.step === "end", points }];
    });
}

function pointOf(item: unknown): Point[] {
    const value = parseUnknownRecord(item)?.value ?? item;
    if (!isUnknownArray(value)) return [];
    const [x, y] = value.slice(0, 2).map((member) => finiteValue(textOf(member)));
    return typeof x === "number" && typeof y === "number" ? [[x, y]] : [];
}

/**
 * The value of a line at one place. A step holds the value of its last point, also between two points, and it has no value
 * outside its points. Each other line gives its nearest point.
 */
function valueAt(points: readonly Point[], at: number, step: boolean): number | undefined {
    let from = 0;
    let to = points.length;
    while (from < to) {
        const middle = (from + to) >> 1;
        if ((points[middle]?.[0] ?? at) <= at) from = middle + 1;
        else to = middle;
    }
    const before = points[from - 1];
    const after = points[from];
    if (step) return after === undefined && before?.[0] !== at ? undefined : before?.[1];
    if (before === undefined || after === undefined) return (before ?? after)?.[1];
    return at - before[0] <= after[0] - at ? before[1] : after[1];
}

function numberText(value: number): string {
    return chartNumberText(formatTableCell(value, "compact-scientific"));
}

/** One line of a tooltip, as an element whose text no parser of HTML reads. */
function row(text: string, color?: string): HTMLElement {
    const line = document.createElement("div");
    if (color !== undefined) {
        const mark = document.createElement("span");
        mark.style.cssText = "display:inline-block;width:10px;height:10px;margin-right:6px;border-radius:50%";
        mark.style.background = color;
        line.append(mark);
    }
    line.append(text);
    return line;
}
