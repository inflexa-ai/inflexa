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

import type { EchartOption } from "./chart.js";
import { drawableOption, registerChartParts } from "./chart-draw.js";
import { exportOption, OUTLINE_RENDERER } from "./chart-renderers.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { CHART_THEMES, type ChartExportSize, type ChartStyle } from "./design.js";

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
    loadedRuntime ??= import("echarts").then((echarts) => {
        // A browser measures a text with the font itself.
        if (typeof document === "undefined") measurePageFont(echarts);
        return echarts;
    });
    return loadedRuntime;
}

let loadedRuntime: Promise<ChartRuntime> | undefined;

/**
 * The width of a text in Inter against its width in Arial, for the regular and for the bold weight. The names of an axis
 * take 0.99 to 1.09 times the width, and 1.02 to 1.16 times in bold.
 */
const INTER_WIDTH = { regular: 1.1, bold: 1.15 } as const;

/**
 * Give the runtime the widths of the page font. With no canvas, it measures each font with the widths of Arial. A name in
 * Inter is wider, thus the layout would cut it at the edge of the picture.
 */
function measurePageFont(echarts: ChartRuntime): void {
    const arial = new Map<string, number>();
    for (let code = 0x20; code < 0x7f; code += 1) {
        const char = String.fromCodePoint(code);
        arial.set(char, echarts.format.getTextRect(char, "100px Arial").width / 100);
    }
    echarts.setPlatformAPI({
        measureText: (text, font = "") => {
            const parts = font.split(" ");
            const size = Number.parseFloat(parts.find((part) => part.endsWith("px")) ?? "12");
            const inter = parts.includes("bold") || parts.includes("700") ? INTER_WIDTH.bold : INTER_WIDTH.regular;
            const scale = size * (font.includes("Inter") ? inter : 1);
            let width = 0;
            // The runtime counts code units, thus a character outside the table takes one text size for each of them.
            for (let index = 0; index < text.length; index += 1) width += (arial.get(text.charAt(index)) ?? 1) * scale;
            return { width };
        },
    });
}

/**
 * Render one option to SVG text at one export size.
 *
 * The chart runtime is code outside the harness, thus its throw becomes the message of an `err`. The instance is
 * disposed in every case, thus no render leaves a timer behind.
 */
export function renderChartSvg(echarts: ChartRuntime, option: EchartOption, size: ChartExportSize): Result<string, string> {
    return stillSvg(echarts, () => exportOption(option, size.textPx, size.widthPx, size.heightPx), size);
}

/**
 * Render the option of a chat card to SVG text, with the layout that a host gives it. A host draws the option as it is,
 * thus the axis and legend fit of an export would hide a label that a person sees cut.
 *
 * The runtime does not escape each style of the option in its SVG, and it keeps the URL of an image. Thus the SVG of an
 * untrusted option goes only to a renderer that runs no script and loads no resource, never to a browser.
 */
export function renderCardSvg(echarts: ChartRuntime, option: EchartOption, size: ChartExportSize): Result<string, string> {
    return stillSvg(echarts, () => ({ ...option, tooltip: undefined, toolbox: undefined, animation: false }), size);
}

function stillSvg(echarts: ChartRuntime, optionOf: () => EchartOption, size: ChartExportSize): Result<string, string> {
    let chart: Echarts.ECharts | undefined;
    // The axis jitter of the chart runtime places a point that finds no free place with `Math.random`. The
    // render below runs to its end in one synchronous call, thus the seeded sequence serves this render alone,
    // and the same option gives the same points and the same bytes. The finally block puts the global back.
    const random = Math.random;
    Math.random = seededRandom(EXPORT_RANDOM_SEED);
    try {
        chart = drawnChart(echarts, optionOf(), size);
        return ok(finishedSvg(chart.renderToSVGString(), size));
    } catch (cause) {
        return err(errorMessageOf(cause) ?? textOf(cause));
    } finally {
        Math.random = random;
        chart?.dispose();
    }
}

function styleOf(theme: string): ChartStyle {
    const entry = CHART_THEMES.find(({ name }) => name === theme);
    if (entry === undefined) throw new Error(`no chart theme has the name ${theme}`);
    return entry.style;
}

/** One laid-out instance of the chart runtime with no document, in the theme of the size. The caller disposes it. */
function drawnChart(echarts: ChartRuntime, option: EchartOption, size: ChartExportSize): Echarts.ECharts {
    registerChartParts(echarts);
    const chart = echarts.init(null, size.theme, { renderer: "svg", ssr: true, width: size.widthPx, height: size.heightPx });
    try {
        chart.setOption(drawableOption(option, styleOf(size.theme)));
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
        // The export keeps each series object that it does not replace, thus the index of an entry in the export is its layout index.
        const laidOut = isUnknownArray(exported.series) ? exported.series : [];
        const layers = laidOut.map(pointLayerOf);
        const ends = laidOut.map((entry, index) => endsOf(layers[index]) ?? entry);
        const layout = drawnChart(echarts, { ...exported, series: ends }, size);
        chart = layout;
        const thinned = series.map((entry: unknown) => {
            const seriesIndex = laidOut.indexOf(entry);
            const layer = layers[seriesIndex];
            return layer === undefined ? entry : thinnedSeries(layer, (value) => layout.convertToPixel({ seriesIndex }, value));
        });
        return ok({ ...option, series: thinned });
    } catch (cause) {
        return err(errorMessageOf(cause) ?? textOf(cause));
    } finally {
        chart?.dispose();
    }
}

/**
 * The option with each layer of `least` points or more as one path. A path is one element for the runtime and for the reader of the SVG, and
 * a circle for each point takes most of the memory of a large picture. A path has one color and one size of its points,
 * thus an option with a scale of colors or sizes stays as it is, and so does a layer where a point has its own look.
 */
export function onePathLayers(option: EchartOption, least = 1): EchartOption {
    if (!isUnknownArray(option.series) || option.visualMap !== undefined) return option;
    const series = option.series.map((entry) => {
        const points = pointSeriesOf(entry);
        return points === undefined || points.data.length < least || points.data.some(hasOwnLook)
            ? entry
            : { ...points.fields, large: true, largeThreshold: 1 };
    });
    return { ...option, series };
}

/** True for a point with a member beside its place and its name, for example its own color or size. */
function hasOwnLook(item: unknown): boolean {
    // A plain pair needs no parse, and a layer can hold a million of them.
    if (isUnknownArray(item)) return false;
    const fields = parseUnknownRecord(item);
    return fields !== undefined && Object.keys(fields).some((member) => member !== "value" && member !== "name");
}

type PointSeries = { readonly fields: Record<string, unknown>; readonly data: readonly unknown[] };

/** The points of one layer. `ends` are the places of the points that give each axis its range. */
type PointLayer = PointSeries & {
    readonly values: readonly (Coordinate[] | undefined)[];
    readonly ends: ReadonlySet<number>;
};

/**
 * The parts of a series that draws a point for each row: a `scatter` whose symbol draws and which shows no series
 * label. A scatter of size zero, or one with a shown label, carries names, and each name stays.
 */
function pointSeriesOf(series: unknown): PointSeries | undefined {
    const fields = parseUnknownRecord(series);
    if (fields === undefined || !isUnknownArray(fields.data)) return undefined;
    if (fields.type !== "scatter" || fields.symbolSize === 0 || fields.symbol === "none") return undefined;
    if (parseUnknownRecord(fields.label)?.show === true) return undefined;
    return { fields, data: fields.data };
}

function pointLayerOf(series: unknown): PointLayer | undefined {
    const points = pointSeriesOf(series);
    if (points === undefined) return undefined;
    const values = points.data.map(pointValue);
    return { ...points, values, ends: extremeIndexes(values) };
}

/**
 * A point layer with only the points that give the axes their range. The layout then makes no element for each point,
 * which takes most of the memory of a large draw. A category axis can take its names from the points, thus such a layer
 * stays whole.
 */
function endsOf(layer: PointLayer | undefined): unknown {
    if (layer === undefined) return undefined;
    const { fields, data, values, ends } = layer;
    if (values.some((value) => value === undefined || typeof value[0] === "string" || typeof value[1] === "string")) return fields;
    return { ...fields, data: data.filter((_item, index) => ends.has(index)) };
}

/** One series of a point layer with the first point of each pixel and the points at the extremes of each axis. */
function thinnedSeries({ fields, data, values, ends }: PointLayer, pixelOf: (value: Coordinate[]) => number | number[]): unknown {
    const kept = new Set(ends);
    const pixels = new Set<number>();
    for (const [index, value] of values.entries()) {
        const pixel = value === undefined ? undefined : pointPixel(pixelOf(value));
        if (pixel === undefined) {
            kept.add(index);
        } else if (!pixels.has(pixel)) {
            pixels.add(pixel);
            kept.add(index);
        }
    }
    return { ...fields, data: data.filter((_item, index) => kept.has(index)) };
}

/** One coordinate of a scatter item: a finite number on a value axis, or the name of a category. */
type Coordinate = string | number;

function coordinateOf(value: unknown): Coordinate | undefined {
    return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? value : undefined;
}

/** The leading coordinate pair of one scatter item, or `undefined` for an item that holds no such pair. A member after the pair stays out of the layout. */
function pointValue(item: unknown): Coordinate[] | undefined {
    const value = parseUnknownRecord(item)?.value ?? item;
    if (!isUnknownArray(value)) return undefined;
    const x = coordinateOf(value[0]);
    const y = coordinateOf(value[1]);
    return x === undefined || y === undefined ? undefined : [x, y];
}

/** The pixels of one row in the number of a pixel. A picture is much smaller. */
const PIXEL_ROW = 2 ** 20;

/** The number of the pixel of one laid-out point, or `undefined` for a point at no pixel or far outside of the picture. */
function pointPixel(pixel: number | number[]): number | undefined {
    if (!Array.isArray(pixel)) return undefined;
    const [x, y] = pixel;
    const isNear = (place: number | undefined): place is number => place !== undefined && Math.abs(place) < PIXEL_ROW / 2;
    if (!isNear(x) || !isNear(y)) return undefined;
    return Math.floor(y) * PIXEL_ROW + Math.floor(x);
}

/**
 * The index of the least and the greatest point on each value axis, and of the least one over 0, where a log axis starts.
 * A category axis keeps each name in its own pixel.
 */
function extremeIndexes(values: readonly (Coordinate[] | undefined)[]): Set<number> {
    const extremes = new Set<number>();
    for (const axis of [0, 1]) {
        let least: { index: number; value: number } | undefined;
        let leastPositive: { index: number; value: number } | undefined;
        let greatest: { index: number; value: number } | undefined;
        for (const [index, value] of values.entries()) {
            const coordinate = value?.[axis];
            if (typeof coordinate !== "number") continue;
            if (least === undefined || coordinate < least.value) least = { index, value: coordinate };
            if (coordinate > 0 && (leastPositive === undefined || coordinate < leastPositive.value)) leastPositive = { index, value: coordinate };
            if (greatest === undefined || coordinate > greatest.value) greatest = { index, value: coordinate };
        }
        for (const end of [least, leastPositive, greatest]) if (end !== undefined) extremes.add(end.index);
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
