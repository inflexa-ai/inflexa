/**
 * The zoom controls of a chart on the screen, and the axis labels while a zoom narrows an axis. The module imports no
 * Node module, thus a browser loads it.
 */

import type { ECharts } from "echarts";

import type { ChartType } from "../contracts/report-blocks.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { EchartOption } from "./chart.js";
import { GENOME_MEMBER } from "./chart-draw.js";

/** The dense cartesian forms. A reader zooms into a cloud of many points to read one region. */
const ZOOMED_CHARTS: readonly ChartType[] = ["scatter", "embedding", "volcano", "ma", "manhattan", "qq", "locuszoom"];

export function takesZoom(chartType: ChartType | undefined): boolean {
    return chartType !== undefined && ZOOMED_CHARTS.includes(chartType);
}

const ICON_COLOR = "#64748b";
const ACTIVE_COLOR = "#576dea";

/** The least width of a chart that shows the controls. Under it a legend of a figure can reach the place of the controls. */
export const ZOOM_MIN_WIDTH_PX = 640;

/**
 * The zoom, the undo, and the restore of the chart runtime, in the band that `CHART_CONTROLS_BAND_PX` keeps free. The
 * zoom takes the axes that show. A hidden x axis belongs to a track under the plot, and it follows the plot.
 */
export function zoomToolbox(option: Readonly<EchartOption>): EchartOption {
    return {
        ...TOOLBOX,
        feature: {
            dataZoom: {
                title: { zoom: "Zoom", back: "Undo zoom" },
                filterMode: "none",
                xAxisIndex: shownAxes(option.xAxis),
                yAxisIndex: shownAxes(option.yAxis),
            },
            restore: { title: "Restore" },
        },
    };
}

function shownAxes(axes: unknown): number[] {
    return listOf(axes).flatMap((axis, index) => (parseUnknownRecord(axis)?.show === false ? [] : [index]));
}

const TOOLBOX: EchartOption = {
    right: 4,
    top: 0,
    padding: 5,
    itemSize: 14,
    itemGap: 12,
    iconStyle: { borderColor: ICON_COLOR, borderWidth: 1.25 },
    emphasis: { iconStyle: { borderColor: ACTIVE_COLOR, textFill: ACTIVE_COLOR, textFontSize: 10 } },
};

type AxisName = "xAxis" | "yAxis";

/** The part of a zoom component of the chart runtime that the labels read. */
type ZoomComponent = {
    getPercentRange(): readonly [number, number] | undefined;
    getValueRange(): readonly [number, number] | undefined;
    eachTargetAxis(visit: (dimension: string, index: number) => void): void;
};

type ChartModel = {
    eachComponent(type: "dataZoom", visit: (zoom: ZoomComponent) => void): void;
};

/**
 * Keep the axis labels of a drawn chart true to its zoom. `option` is the option that the chart drew.
 *
 * A zoom fixes the ends of an axis to the ends of the selected box, and the runtime prints each end beside the round
 * labels. Thus a zoomed value axis hides its two end labels. A genome axis names the chromosomes with a series, and it
 * shows its own positions only while a zoom narrows it.
 */
export function watchZoom(chart: ECharts, option: Readonly<EchartOption>): void {
    chart.on("datazoom", () => {
        chart.setOption(zoomLabels(option, zoomedAxes(chart)));
    });
}

/** The range of each axis that a zoom narrows, by the name of the axis, for example `xAxis0`. */
type ZoomedAxes = ReadonlyMap<string, readonly [number, number]>;

function zoomedAxes(chart: object): ZoomedAxes {
    const zoomed = new Map<string, readonly [number, number]>();
    if (!holdsModel(chart)) return zoomed;
    chart.getModel().eachComponent("dataZoom", (zoom) => {
        const [from, to] = zoom.getPercentRange() ?? [0, 100];
        const range = zoom.getValueRange();
        if (range === undefined || (from <= 0 && to >= 100)) return;
        zoom.eachTargetAxis((dimension, index) => zoomed.set(`${dimension}Axis${String(index)}`, range));
    });
    return zoomed;
}

/**
 * The public option of a chart drops the zoom components of the toolbox, and only the model holds their range. The
 * runtime declares no type for the model. The harness pins the exact version of the runtime, and a test zooms a chart of
 * that version, thus the shape holds.
 */
function holdsModel(chart: object): chart is { getModel(): ChartModel } {
    return "getModel" in chart;
}

/** The change of the option that gives each axis the labels of its zoom, or its own labels at the full range. */
function zoomLabels(option: Readonly<EchartOption>, zoomed: ZoomedAxes): EchartOption {
    const series: EchartOption[] = [];
    const axesOf = (name: AxisName): EchartOption[] =>
        listOf(option[name]).map((entry, index) => {
            const axis = parseUnknownRecord(entry) ?? {};
            const label = parseUnknownRecord(axis.axisLabel) ?? {};
            const zoom = zoomed.has(`${name}${String(index)}`);
            // The runtime reads `null` as an unset member. A merge ignores `undefined`.
            const axisLabel: EchartOption = {};
            if (axis.type !== "category") {
                axisLabel.showMinLabel = zoom ? false : (label.showMinLabel ?? null);
                axisLabel.showMaxLabel = zoom ? false : (label.showMaxLabel ?? null);
            }
            const genome = parseUnknownRecord(axis[GENOME_MEMBER]);
            if (genome !== undefined) {
                axisLabel.show = zoom ? true : (label.show ?? null);
                for (const drawn of listOf(option.series)) {
                    const fields = parseUnknownRecord(drawn);
                    if (fields?.name !== genome.names) continue;
                    series.push({ name: genome.names, label: { show: zoom ? false : (parseUnknownRecord(fields?.label)?.show ?? null) } });
                }
            }
            if (name === "yAxis" || axis.show !== false) return { axisLabel };
            const range = zoomed.get("xAxis0");
            for (const drawn of listOf(option.series)) {
                const fields = parseUnknownRecord(drawn);
                if (fields?.xAxisIndex === index && fields.name !== undefined) series.push(range === undefined ? fields : cutTrack(fields, range));
            }
            const [min, max] = range ?? [axis.min ?? null, axis.max ?? null];
            return { axisLabel, min, max };
        });
    const axes = { xAxis: axesOf("xAxis"), yAxis: axesOf("yAxis") };
    return series.length === 0 ? axes : { ...axes, series };
}

/**
 * A track series with each span cut to the range. The runtime drops a line with one end outside the axis, thus a gene that
 * reaches past the zoom would vanish. The name of a span is a point of the series, and it goes to the middle of the part
 * that shows.
 */
function cutTrack(fields: Readonly<Record<string, unknown>>, [from, to]: readonly [number, number]): EchartOption {
    const names: unknown[] = [];
    const spans: unknown[] = [];
    const points = listOf(fields.data);
    const lines = parseUnknownRecord(fields.markLine);
    for (const [index, line] of listOf(lines?.data).entries()) {
        const [start, end] = listOf(line).map((side) => parseUnknownRecord(side) ?? {});
        const [startX, y] = listOf(start?.coord);
        const [endX] = listOf(end?.coord);
        if (typeof startX !== "number" || typeof endX !== "number" || endX < from || startX > to) continue;
        const [left, right] = [Math.max(startX, from), Math.min(endX, to)];
        spans.push([
            { ...start, coord: [left, y] },
            { ...end, coord: [right, y] },
        ]);
        names.push({ ...parseUnknownRecord(points[index]), value: [(left + right) / 2, y] });
    }
    return { ...fields, data: names, markLine: { ...lines, data: spans } };
}

function listOf(member: unknown): readonly unknown[] {
    if (member === undefined || member === null) return [];
    return isUnknownArray(member) ? member : [member];
}
