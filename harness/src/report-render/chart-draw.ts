/**
 * The draw module of a report chart, for the harness and for each client that draws the option of a report view.
 *
 * The option of a view is JSON, thus a custom series and the formatter of a genome axis are names in it. A caller
 * registers the themes and the named renderers with its own chart runtime one time, and it draws the option that
 * `drawableOption` gives for the style of its theme. The module imports no Node module, thus a browser loads it.
 */

import type * as Echarts from "echarts";

import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { textOf } from "../lib/unknown-text.js";
import type { EchartOption } from "./chart.js";
import { CHART_RENDERERS, type PlotEdges, type RenderApi, type RenderPaint } from "./chart-renderers.js";
import { CHART_FONT_STACK, CHART_THEMES, chartTheme, GUIDE_LINE_COLOR, styledColor, type ChartStyle } from "./design.js";

/** The part of the chart runtime that holds the registries of the themes and of the named renderers. */
export type ChartRegistries = Pick<typeof Echarts, "registerTheme" | "registerCustomSeries">;

/** The name that the label formatter of a genome axis carries in an option, and the member of the axis that the formatter reads. */
export const GENOME_POSITION_FORMATTER = "genome-position";
export const GENOME_MEMBER = "genome";

/** The genome member of an axis: the series that names the chromosomes, and the start and the label of each chromosome in position order. */
export type GenomeAxis = {
    readonly names: string;
    readonly starts: ReadonlyArray<readonly [number, string]>;
};

/** The bases in one megabase, the unit of a position on a genome axis. */
const BASES_PER_MEGABASE = 1e6;

/** The decimals of a position on a genome axis, in megabases: one kilobase. */
const GENOME_POSITION_DIGITS = 3;

/** The edges of a plot on two axes. Another coordinate system, for example a radar, has none. */
function plotOf(coordSys: unknown): PlotEdges | undefined {
    const { x, y, width, height } = parseUnknownRecord(coordSys) ?? {};
    if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number") return undefined;
    return { left: x, right: x + width, top: y, bottom: y + height };
}

/** Register each theme and each named renderer. A second registration of one name gives the same value. */
export function registerChartParts(runtime: ChartRegistries): void {
    for (const theme of CHART_THEMES) runtime.registerTheme(theme.name, chartTheme(theme.textPx, theme.style));
    for (const { name, render } of CHART_RENDERERS) {
        runtime.registerCustomSeries(name, (params, api) => render({ itemPayload: params.itemPayload, plot: plotOf(params.coordSys) }, rendererApi(api)));
    }
}

/**
 * The option that the chart runtime draws in one style: each named axis formatter is its function, and each color and each
 * font is the one of the style. The input stays as it is.
 */
export function drawableOption(option: Readonly<EchartOption>, style: ChartStyle): EchartOption {
    const drawable = Object.fromEntries(Object.entries(option).map(([key, part]) => [key, styledPart(part, key, style)]));
    for (const key of ["xAxis", "yAxis"]) {
        const axes = drawable[key];
        if (axes !== undefined) drawable[key] = isUnknownArray(axes) ? axes.map(boundAxis) : boundAxis(axes);
    }
    if (drawable.tooltip !== undefined) drawable.tooltip = safeTooltip(drawable.tooltip);
    if (isUnknownArray(drawable.series)) drawable.series = drawable.series.map((series) => safeSeriesFormatters(paintedSeries(series, style)));
    return drawable;
}

const PLACEHOLDERS = ["{a}", "{b}", "{c}", "{d}"] as const;

function hasTemplatePlaceholder(text: string): boolean {
    return PLACEHOLDERS.some((token) => text.includes(token));
}

function escapeHtml(text: string): string {
    return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function formattedValue(value: unknown): string {
    if (value === undefined || value === null) return "";
    if (isUnknownArray(value)) return value.map((entry) => formattedValue(entry)).join(",");
    return typeof value === "string" ? value : textOf(value);
}

/**
 * ECharts `formatTpl` substitutes placeholders through `String.prototype.replace`, which interprets `$&` and re-scans
 * earlier values for `{b}`. A single-pass scan keeps literal characters in series names, item names, and values.
 */
export function formatChartTemplate(template: string, params: unknown, encode: boolean): string {
    const fields = parseUnknownRecord(params) ?? {};
    const data = parseUnknownRecord(fields.data);
    const tokenValue = (key: string): string => {
        let raw = "";
        if (key === "a") raw = typeof fields.seriesName === "string" ? fields.seriesName : textOf(fields.seriesName);
        else if (key === "b") {
            // Graph links address nodes by index, so `{b}` otherwise formats "0 > 1" instead of the link name.
            const named = fields.dataType === "edge" && typeof data?.name === "string" ? data.name : fields.name;
            raw = typeof named === "string" ? named : textOf(named);
        } else if (key === "c") raw = formattedValue(fields.value);
        else if (key === "d") raw = fields.percent === undefined ? "" : textOf(fields.percent);
        return encode ? escapeHtml(raw) : raw;
    };
    let out = "";
    for (let i = 0; i < template.length; i += 1) {
        const key = template.charAt(i) === "{" && template.charAt(i + 2) === "}" ? template.charAt(i + 1) : "";
        if (key === "a" || key === "b" || key === "c" || key === "d") {
            out += tokenValue(key);
            i += 2;
        } else {
            out += template.charAt(i);
        }
    }
    return out;
}

function safeTemplate(template: string, encode: boolean): (params: unknown) => string {
    return (params) => formatChartTemplate(template, params, encode);
}

function safeTooltip(tooltip: unknown): unknown {
    const fields = parseUnknownRecord(tooltip);
    if (fields === undefined || typeof fields.formatter !== "string" || !hasTemplatePlaceholder(fields.formatter)) return tooltip;
    return { ...fields, formatter: safeTemplate(fields.formatter, true) };
}

function safeLabel(label: unknown, literalOnly: boolean): unknown {
    const fields = parseUnknownRecord(label);
    if (fields === undefined || typeof fields.formatter !== "string") return label;
    const text = fields.formatter;
    if (literalOnly) return { ...fields, formatter: () => text };
    return hasTemplatePlaceholder(text) ? { ...fields, formatter: safeTemplate(text, false) } : label;
}

function safeItemFormatters(item: unknown): unknown {
    const fields = parseUnknownRecord(item);
    if (fields === undefined) return item;
    let out = fields;
    if (fields.tooltip !== undefined) out = { ...out, tooltip: safeTooltip(fields.tooltip) };
    if (fields.label !== undefined) out = { ...out, label: safeLabel(fields.label, false) };
    return out;
}

function safeMarkLabelEntries(mark: unknown): unknown {
    const fields = parseUnknownRecord(mark);
    if (fields === undefined) return mark;
    let out = fields;
    if (fields.tooltip !== undefined) out = { ...out, tooltip: safeTooltip(fields.tooltip) };
    if (isUnknownArray(fields.data)) {
        out = {
            ...out,
            data: fields.data.map((entry: unknown) => {
                if (isUnknownArray(entry)) {
                    return entry.map((point: unknown) => {
                        const pointFields = parseUnknownRecord(point);
                        return pointFields?.label === undefined ? point : { ...pointFields, label: safeLabel(pointFields.label, true) };
                    });
                }
                const entryFields = parseUnknownRecord(entry);
                return entryFields?.label === undefined ? entry : { ...entryFields, label: safeLabel(entryFields.label, true) };
            }),
        };
    }
    return out;
}

function safeSeriesFormatters(series: unknown): unknown {
    const fields = parseUnknownRecord(series);
    if (fields === undefined) return series;
    let out = fields;
    if (fields.tooltip !== undefined) out = { ...out, tooltip: safeTooltip(fields.tooltip) };
    if (fields.label !== undefined) out = { ...out, label: safeLabel(fields.label, false) };
    if (fields.markLine !== undefined) out = { ...out, markLine: safeMarkLabelEntries(fields.markLine) };
    if (fields.markArea !== undefined) out = { ...out, markArea: safeMarkLabelEntries(fields.markArea) };
    if (isUnknownArray(fields.data)) {
        const hasObject = fields.data.some((entry) => parseUnknownRecord(entry) !== undefined);
        if (hasObject) out = { ...out, data: fields.data.map(safeItemFormatters) };
    }
    if (isUnknownArray(fields.links)) {
        const hasObject = fields.links.some((entry) => parseUnknownRecord(entry) !== undefined);
        if (hasObject) out = { ...out, links: fields.links.map(safeItemFormatters) };
    }
    return out;
}

/** The members of an option that hold a color, or a list of colors. Each other text is data or a name. */
const COLOR_MEMBERS: ReadonlySet<string> = new Set(["color", "colors", "borderColor", "textBorderColor", "backgroundColor", "fill", "stroke", "ground"]);

/** One part of an option with the colors and the font of the style. `member` is the nearest member that holds the part. */
function styledPart(part: unknown, member: string, style: ChartStyle): unknown {
    if (typeof part === "string") {
        if (member === "fontFamily") return part === CHART_FONT_STACK ? style.fontFamily : part;
        return COLOR_MEMBERS.has(member) ? styledColor(part, style) : part;
    }
    if (isUnknownArray(part)) return part.map((entry) => styledPart(entry, member, style));
    const fields = parseUnknownRecord(part);
    return fields === undefined ? part : Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, styledPart(value, key, style)]));
}

/** A custom series with the colors that its renderer draws with, because a renderer reads no theme. */
function paintedSeries(series: unknown, style: ChartStyle): unknown {
    const fields = parseUnknownRecord(series);
    if (fields?.type !== "custom") return series;
    const paint: RenderPaint = { ink: style.ink, guide: styledColor(GUIDE_LINE_COLOR, style), ground: style.ground };
    return { ...fields, itemPayload: { ...parseUnknownRecord(fields.itemPayload), paint } };
}

function boundAxis(axis: unknown): unknown {
    const fields = parseUnknownRecord(axis);
    const label = parseUnknownRecord(fields?.axisLabel);
    if (label?.formatter !== GENOME_POSITION_FORMATTER) return axis;
    return { ...fields, axisLabel: { ...label, formatter: genomePosition(genomeStarts(fields?.[GENOME_MEMBER])) } };
}

function genomeStarts(member: unknown): Array<[number, string]> {
    const starts = parseUnknownRecord(member)?.starts;
    if (!isUnknownArray(starts)) return [];
    return starts.flatMap((entry): Array<[number, string]> => {
        if (!isUnknownArray(entry)) return [];
        const [start, label] = entry;
        return typeof start === "number" && typeof label === "string" ? [[start, label]] : [];
    });
}

/** The label of a cumulative position: the chromosome that holds it, and the distance from the start of that chromosome. */
function genomePosition(starts: ReadonlyArray<readonly [number, string]>): (value: number) => string {
    return (value) => {
        const [start, label] = starts.filter(([from]) => from < value).at(-1) ?? starts[0] ?? [];
        if (start === undefined || label === undefined) return String(value);
        return `${label}: ${String(Number(((value - start) / BASES_PER_MEGABASE).toFixed(GENOME_POSITION_DIGITS)))} Mb`;
    };
}

/** One pair of pixel numbers, as a renderer reads it from the coordinate of the chart runtime. */
function pixelPair(values: readonly number[] | number): [number, number] {
    if (typeof values === "number") return [values, values];
    return [values[0] ?? Number.NaN, values[1] ?? Number.NaN];
}

/**
 * The part of the chart runtime API that a renderer reads, taken from the API of the runtime.
 *
 * The runtime types each item dimension as its parsed value, and the derivation writes numbers alone,
 * thus the number and text conversions read the same values that the raw API gives.
 */
export function rendererApi(api: Echarts.CustomSeriesRenderItemAPI): RenderApi {
    return {
        value: (dimension) => Number(api.value(dimension)),
        coord: (point) => pixelPair(api.coord(point)),
        size: (delta) => pixelPair(api.size?.(delta) ?? []),
        visual: (name) => textOf(api.visual(name)),
    };
}
