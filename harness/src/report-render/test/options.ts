/**
 * The typed reads that a report-render test makes over a produced ECharts option.
 *
 * An accessor fails the test when a present value carries the wrong shape. It never filters a malformed
 * entry away and never invents a default, so an assertion reads the option that the renderer built.
 */

import * as echarts from "echarts";

import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { textOf } from "../../lib/unknown-text.js";
import type { EchartOption, SeriesRows } from "../chart.js";
import { registerChartParts } from "../chart-draw.js";
import { renderChartSvg } from "../chart-export.js";
import { CHART_BODY_PX, CHART_EXPORT_SIZES, exportSizeFor, type ChartExportSize } from "../design.js";

/** The JSON text of a value, or `undefined` when the value holds no JSON form. The lib signature types
 * the result `string`, but it gives back `undefined` for a value it cannot hold. */
function stringifyJson(value: unknown): string | undefined {
    return JSON.stringify(value);
}

function fail(what: string, value: unknown): never {
    const shown = stringifyJson(value)?.slice(0, 80) ?? textOf(value);
    throw new Error(`the produced option holds ${what} in another shape: ${shown}`);
}

/** The option object that a value holds, or a failed test. */
export function optionOf(value: unknown): EchartOption {
    const option = parseUnknownRecord(value);
    if (option === undefined) fail("an option object", value);
    return option;
}

/** The series of an option, each entry an option object. */
export function seriesOf(option: EchartOption): EchartOption[] {
    if (!isUnknownArray(option.series)) fail("a series array", option.series);
    return option.series.map((entry) => optionOf(entry));
}

/** The rows of a series of points, or a failed test for a series of marks. */
export function pointRows(rows: SeriesRows | undefined): number[] {
    if (!(rows instanceof Uint32Array)) fail("the row of each point", rows);
    return [...rows];
}

/** The array of option objects that the named member holds, each entry an option object. */
export function optionArray(option: EchartOption, key: string): EchartOption[] {
    if (!isUnknownArray(option[key])) fail(`a ${key} array`, option[key]);
    return option[key].map((entry) => optionOf(entry));
}

/** The option object that the named member holds, or a failed test. */
export function optionAt(option: EchartOption, key: string): EchartOption {
    return optionOf(option[key]);
}

/** The number that a value holds, or a failed test. */
export function optionNumber(value: unknown): number {
    if (typeof value !== "number") fail("a number", value);
    return value;
}

/** The array of numbers that a value holds, or a failed test. */
export function optionNumbers(value: unknown): number[] {
    if (!isUnknownArray(value)) fail("a number array", value);
    return value.map((entry) => optionNumber(entry));
}

/** The array of number arrays that a value holds, or a failed test. */
export function optionNumberRows(value: unknown): number[][] {
    if (!isUnknownArray(value)) fail("a number matrix", value);
    return value.map((entry) => optionNumbers(entry));
}

/** The grid of an option at an index, or a failed test. */
export function gridAt(option: EchartOption, index: number): EchartOption {
    return optionEntry(optionArray(option, "grid"), index, "grid");
}

/** The option object that a list holds at an index, or a failed test. */
export function optionEntry(options: EchartOption[], index: number, what: string): EchartOption {
    const entry = options[index];
    if (entry === undefined) fail(`a ${what} at index ${index}`, entry);
    return entry;
}

/** The data of the mark line of an option: empty when the option holds no mark line. The entries stay as
 * the renderer built them, because one mark line mixes guide objects with pairs of line ends. */
export function markLineData(option: EchartOption): unknown[] {
    const line = optionMaybe(option, "markLine");
    return line === undefined ? [] : optionList(line.data);
}

/** The array that a value holds, or a failed test. */
export function optionList(value: unknown): unknown[] {
    if (!isUnknownArray(value)) fail("an array", value);
    return value;
}

/** The option object that the named member holds when the member is present, or `undefined`. */
export function optionMaybe(option: EchartOption, key: string): EchartOption | undefined {
    return option[key] === undefined ? undefined : optionAt(option, key);
}

/** The array of strings that a value holds, or a failed test. */
export function optionStrings(value: unknown): string[] {
    if (!isUnknownArray(value)) fail("a string array", value);
    return value.map((entry) => {
        if (typeof entry !== "string") fail("a string", entry);
        return entry;
    });
}

/** The rows of option pairs that a mark line holds, or a failed test. */
export function optionPairRows(value: unknown): Array<[EchartOption, EchartOption]> {
    if (!isUnknownArray(value)) fail("a pair-row array", value);
    return value.map((row) => {
        const entries = optionList(row).map((entry) => optionOf(entry));
        const [from, to] = entries;
        if (from === undefined || to === undefined) fail("a pair of options", row);
        return [from, to];
    });
}

/** The array of option objects that a value holds, or a failed test. */
export function optionsOf(value: unknown): EchartOption[] {
    if (!isUnknownArray(value)) fail("an option array", value);
    return value.map((entry) => optionOf(entry));
}

/** The pair of numbers that a value holds, or a failed test. */
export function optionPair(value: unknown): [number, number] {
    const [first, second] = optionNumbers(value);
    if (first === undefined || second === undefined) fail("a pair of numbers", value);
    return [first, second];
}

/** The SVG text of one option at the two journal columns, for a chart of a body height. */
export function columnSvgs(option: EchartOption, bodyPx: number = CHART_BODY_PX): { single: string; double: string } {
    const draw = (size: ChartExportSize): string => renderChartSvg(echarts, option, exportSizeFor(size, bodyPx))._unsafeUnwrap();
    return { single: draw(CHART_EXPORT_SIZES.single), double: draw(CHART_EXPORT_SIZES.double) };
}

type HoverSeries = { formatTooltip(dataIndex: number, multiple: boolean, dataType: "edge" | undefined): unknown };

/** The runtime declares no type for its model. The harness pins the exact version of the runtime, thus the shape holds. */
function holdsSeries(chart: object): chart is { getModel(): { getSeriesByIndex(index: number): HoverSeries } } {
    return "getModel" in chart;
}

/** The lines that the runtime writes in the tooltip of the first item of a series: the name of the series, then a name and a value. */
export function hoverOf(option: EchartOption, seriesIndex: number, dataType?: "edge"): string[] {
    registerChartParts(echarts);
    const drawn = echarts.init(null, null, { renderer: "svg", ssr: true, width: 600, height: 400 });
    try {
        drawn.setOption({ ...option, animation: false });
        // The declared type hides the model, thus the guard reads the chart as a plain object.
        const held: object = drawn;
        if (!holdsSeries(held)) return fail("a model", held);
        const lines: string[] = [];
        const read = (part: unknown): void => {
            const block = parseUnknownRecord(part);
            if (block === undefined) return;
            if (typeof block.header === "string" && block.header !== "") lines.push(block.header);
            if (block.type === "nameValue")
                lines.push(
                    [block.name, block.noValue === true || isUnknownArray(block.value) ? "" : block.value]
                        .map(textOf)
                        .filter((text) => text !== "")
                        .join(" "),
                );
            for (const inner of isUnknownArray(block.blocks) ? block.blocks : []) read(inner);
        };
        read(held.getModel().getSeriesByIndex(seriesIndex).formatTooltip(0, false, dataType));
        return lines;
    } finally {
        drawn.dispose();
    }
}
