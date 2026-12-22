/**
 * The still SVG of one chart: the server-side render of the chart runtime at one export size.
 *
 * The render draws the option of the report view in the theme of the size, through the same named renderers
 * as each client. Thus the chart that a reader sees is the chart that a file gets.
 *
 * The bytes are a pure function of the option. The chart runtime numbers its instances and its style
 * classes with counters of the whole process, thus two renders of one option differ in those tokens alone.
 * The export renumbers each token in order of first appearance, and two renders give one byte sequence.
 */

import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";

import type * as Echarts from "echarts";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { EchartOption } from "./chart.js";
import { drawableOption, registerChartParts } from "./chart-draw.js";
import { exportOption, OUTLINE_RENDERER } from "./chart-renderers.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { ChartExportSize } from "./design.js";

/** One instance token of the chart runtime: a class, a clip path, or a gradient, for example `zr1-cls-2`. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the chart-runtime token grammar (zr<digits>-<family>-<n>); the renumbering rewrites exactly these tokens and nothing else.
const INSTANCE_TOKEN = /zr\d+-[a-z]+-?\d+/g;

/**
 * The places where the chart runtime writes an instance token: the value of an `id` or a `class` attribute,
 * a `url(#...)` reference, and the style block. A text node is none of them, thus a category name that
 * reads as a token keeps its text.
 */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the three attribute and reference places carry the tokens; the alternation bounds the rewrite to them.
const TOKEN_PLACES = /\s(?:id|class)="[^"]*"|url\(#[^)]*\)|<style[^>]*>[\s\S]*?<\/style>/g;

/** The module of the chart runtime. The SVG export draws with it on the server. */
export type ChartRuntime = typeof Echarts;

/**
 * Load the chart runtime.
 *
 * The runtime loads on the first export and not with this module. The harness entry reaches this module, thus
 * a static import makes each process that loads the harness pay for the runtime, also a process that exports
 * no chart. The module cache keeps the first load, thus a later call costs nothing.
 */
export function loadChartRuntime(): Promise<ChartRuntime> {
    return import("echarts");
}

/**
 * Render one option to SVG text at one export size.
 *
 * The chart runtime is code outside the harness, thus its throw becomes the message of an `err`. The instance is
 * disposed in every case, thus no render leaves a timer behind.
 */
export function renderChartSvg(echarts: ChartRuntime, option: EchartOption, size: ChartExportSize): Result<string, string> {
    let chart: Echarts.ECharts | undefined;
    // The axis jitter of the chart runtime places a point that finds no free place with `Math.random`. The
    // render below runs to its end in one synchronous call, thus the seeded sequence serves this render alone,
    // and the same option gives the same points and the same bytes. The finally block puts the global back.
    const random = Math.random;
    Math.random = seededRandom(EXPORT_RANDOM_SEED);
    try {
        chart = drawnChart(echarts, exportOption(option, size.textPx, size.widthPx, size.heightPx), size);
        return ok(finishedSvg(chart.renderToSVGString(), size));
    } catch (cause) {
        return err(errorMessageOf(cause) ?? textOf(cause));
    } finally {
        Math.random = random;
        chart?.dispose();
    }
}

/** One laid-out instance of the chart runtime with no document, in the theme of the size. The caller disposes it. */
function drawnChart(echarts: ChartRuntime, option: EchartOption, size: ChartExportSize): Echarts.ECharts {
    registerChartParts(echarts);
    const chart = echarts.init(null, size.theme, { renderer: "svg", ssr: true, width: size.widthPx, height: size.heightPx });
    try {
        chart.setOption(drawableOption(option));
        return chart;
    } catch (cause) {
        chart.dispose();
        throw cause;
    }
}

/**
 * The option with each point layer cut to one point for each pixel of the export box.
 *
 * A dense scatter draws in the large mode of the runtime: one path of all its points, filled one time, thus a pixel
 * that many points cover reads the same as a pixel that one point covers. The cut keeps the first point of each
 * pixel, and the points at the extremes of each axis, thus the axes keep their range. A point that the runtime
 * places at no pixel stays. The cut reads the layout of the runtime, thus it is a pure function of the option and
 * the size.
 */
export function thinPointLayers(echarts: ChartRuntime, option: EchartOption, size: ChartExportSize): Result<EchartOption, string> {
    const series = option.series;
    if (!Array.isArray(series)) return ok(option);
    let chart: Echarts.ECharts | undefined;
    try {
        const exported = exportOption(option, size.textPx, size.widthPx, size.heightPx);
        const layout = drawnChart(echarts, exported, size);
        chart = layout;
        // The export keeps each series object that it does not replace, thus the index of an entry in the export is its layout index.
        const laidOut = isUnknownArray(exported.series) ? exported.series : [];
        const thinned = series.map((entry: unknown) => {
            const seriesIndex = laidOut.indexOf(entry);
            if (seriesIndex < 0 || !isPointLayer(entry)) return entry;
            return thinnedSeries(entry, (value) => layout.convertToPixel({ seriesIndex }, value));
        });
        return ok({ ...option, series: thinned });
    } catch (cause) {
        return err(errorMessageOf(cause) ?? textOf(cause));
    } finally {
        chart?.dispose();
    }
}

/**
 * True when one series draws a point for each row: a `scatter` whose symbol draws and which shows no series
 * label. A scatter of size zero, or one with a shown label, carries names, and each name stays.
 */
function isPointLayer(series: unknown): boolean {
    const fields = parseUnknownRecord(series);
    if (fields === undefined) return false;
    if (fields.type !== "scatter" || fields.symbolSize === 0 || fields.symbol === "none") return false;
    return parseUnknownRecord(fields.label)?.show !== true;
}

/** One series of a point layer with the first point of each pixel and the points at the extremes of each axis. */
function thinnedSeries(entry: unknown, pixelOf: (value: Coordinate[]) => number | number[]): unknown {
    const fields = parseUnknownRecord(entry);
    if (fields === undefined || !isUnknownArray(fields.data)) return entry;
    const values = fields.data.map(pointValue);
    const kept = extremeIndexes(values);
    const pixels = new Set<string>();
    for (const [index, value] of values.entries()) {
        const pixel = value === undefined ? undefined : pointPixel(pixelOf(value));
        if (pixel === undefined) {
            kept.add(index);
        } else if (!pixels.has(pixel)) {
            pixels.add(pixel);
            kept.add(index);
        }
    }
    return { ...fields, data: fields.data.filter((_item, index) => kept.has(index)) };
}

/** One coordinate of a scatter item: a finite number on a value axis, or the name of a category. */
const CoordinateSchema = z.union([z.string(), z.number()]);
type Coordinate = z.infer<typeof CoordinateSchema>;
const PointSchema = z.tuple([CoordinateSchema, CoordinateSchema]);

/** The leading coordinate pair of one scatter item, or `undefined` for an item that holds no such pair. A member after the pair stays out of the layout. */
function pointValue(item: unknown): Coordinate[] | undefined {
    const value = parseUnknownRecord(item)?.value ?? item;
    if (!isUnknownArray(value)) return undefined;
    const parsed = PointSchema.safeParse(value.slice(0, 2));
    return parsed.success ? parsed.data : undefined;
}

/** The key of the pixel of one laid-out point, or `undefined` when the runtime placed it at no pixel. */
function pointPixel(pixel: number | number[]): string | undefined {
    if (!Array.isArray(pixel)) return undefined;
    const [x, y] = pixel;
    if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    return `${String(Math.floor(x))}:${String(Math.floor(y))}`;
}

/** The index of the least and the greatest point on each value axis. A category axis keeps each name in its own pixel. */
function extremeIndexes(values: readonly (Coordinate[] | undefined)[]): Set<number> {
    const extremes = new Set<number>();
    for (const axis of [0, 1]) {
        let least: { index: number; value: number } | undefined;
        let greatest: { index: number; value: number } | undefined;
        for (const [index, value] of values.entries()) {
            const coordinate = value?.[axis];
            if (typeof coordinate !== "number") continue;
            if (least === undefined || coordinate < least.value) least = { index, value: coordinate };
            if (greatest === undefined || coordinate > greatest.value) greatest = { index, value: coordinate };
        }
        if (least !== undefined) extremes.add(least.index);
        if (greatest !== undefined) extremes.add(greatest.index);
    }
    return extremes;
}

/** The seed of the sequence that stands for `Math.random` during one export. Any fixed value serves. */
const EXPORT_RANDOM_SEED = 0x2f6b1e35;

/**
 * A deterministic sequence of numbers in `[0, 1)` from one seed: the mulberry32 generator. Each call of the
 * returned function gives the next number.
 */
function seededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * The SVG text with its root at the millimeter size. The view box keeps the pixel space, thus a vector editor
 * opens the file at the column width. A size with no millimeter box leaves the root as it is.
 */
function millimeterRoot(svg: string, size: ChartExportSize): string {
    if (size.widthMm === undefined || size.heightMm === undefined) return svg;
    return svg.replace(`<svg width="${size.widthPx}" height="${size.heightPx}"`, `<svg width="${size.widthMm}mm" height="${size.heightMm}mm"`);
}

/**
 * The SVG text with its root at the millimeter size, and with each instance token renumbered.
 *
 * The root states the width and the height of the column in millimeters, and the view box keeps the pixel
 * space of the render. Thus a vector editor opens the file at the column width. The renumber reads the
 * places of the tokens in document order in one pass, thus the style block, each clip path, each gradient,
 * and each element that names one of them agree.
 */
function finishedSvg(svg: string, size: ChartExportSize): string {
    const tokens = new Map<string, string>();
    const renumber = (token: string): string => {
        let next = tokens.get(token);
        if (next === undefined) {
            const family =
                // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the token family (zr<digits>-<letters>) is the runtime's own naming scheme, read verbatim from the token it renumbers.
                /^zr\d+-([a-z]+)/.exec(token)?.[1] ?? "t";
            next = `zr0-${family}-${tokens.size}`;
            tokens.set(token, next);
        }
        return next;
    };
    return millimeterRoot(
        svg.replace(TOKEN_PLACES, (place) => place.replace(INSTANCE_TOKEN, renumber)),
        size,
    );
}

/**
 * The count of coordinates that one option draws, summed over its series.
 *
 * The count bounds a view and a file: a cloud of many thousands of points gives an option and an SVG of many
 * megabytes. An empty slot draws nothing, thus it counts nothing. A radar
 * polygon draws one coordinate for each indicator, and a violin outline draws two vertices for each grid
 * point, thus each counts every coordinate that it draws.
 */
export function plottedPoints(option: EchartOption): number {
    const series = option.series;
    if (!Array.isArray(series)) return 0;
    let count = 0;
    for (const entry of series) {
        const fields = parseUnknownRecord(entry);
        if (fields === undefined) continue;
        if (!isUnknownArray(fields.data)) continue;
        for (const item of fields.data) {
            if (fields.type === "radar") count += polygonCoordinates(item);
            else if (fields.renderItem === OUTLINE_RENDERER) count += outlineVertices(item);
            else count += drawnItem(item) ? 1 : 0;
        }
    }
    return count;
}

/** True when one item draws a coordinate: a number, or a value whose members hold no empty slot. */
function drawnItem(item: unknown): boolean {
    const value = parseUnknownRecord(item)?.value ?? item;
    if (typeof value === "number") return true;
    return Array.isArray(value) && value.every((member) => member !== null && member !== undefined && member !== "-");
}

/**
 * The count of vertices that one violin outline draws. The item leads with the category, the extent, and the
 * offset, then holds one pair for each grid point, and the outline draws each point on its right side and on
 * its left side.
 */
function outlineVertices(item: unknown): number {
    return Array.isArray(item) ? Math.max(0, item.length - OUTLINE_LEAD_MEMBERS) : 0;
}

/** The members of an outline item before its grid pairs: the category, the two ends of the extent, and the offset. */
const OUTLINE_LEAD_MEMBERS = 4;

/** The count of coordinates that one radar polygon draws: each member of its value that is not empty. */
function polygonCoordinates(item: unknown): number {
    const value = parseUnknownRecord(item)?.value;
    return Array.isArray(value) ? value.filter((member) => member !== null && member !== undefined).length : 0;
}
