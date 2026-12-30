/**
 * The named renderers of a custom series, and the option of a still export.
 *
 * The chart runtime draws an interval, a violin outline, an oncoprint cell, and a lollipop stem through a
 * `custom` series. The option of a report view is JSON, thus it holds no function. The derivation writes the
 * name of a renderer as the `renderItem` string, and the chart runtime finds the function under that name in
 * its own registry. `chart-draw.ts` registers each renderer. A series that needs parameters beyond its items
 * carries them as JSON in `itemPayload`, and the renderer reads them from its first argument.
 *
 * A category axis rounds a data coordinate to its category, thus a renderer never adds a fraction of a
 * category to a coordinate. It takes the band of one category in pixels from the runtime, and it shifts the
 * pixel position by a fraction of that band.
 */

import { textOf } from "../lib/unknown-text.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { CustomSeriesRenderItemReturn as EchartsRenderItemReturn } from "echarts";
import { CHART_GROUND, CHART_INK, CHART_PAGE_TEXT_PX, COLOR_SCALE_BAND_PCT, GUIDE_LINE_COLOR } from "./design.js";
/** The renderer name of an interval: an error bar, a confidence interval, or the inner mark of a violin. */
export const INTERVAL_RENDERER = "interval";

/** The renderer name of a violin outline. */
export const OUTLINE_RENDERER = "outline";

/** The renderer name of one oncoprint cell: the gray ground and the glyph of its alteration class. */
export const CELL_GLYPH_RENDERER = "cell-glyph";

/** The renderer name of one lollipop mutation: a stem from zero and a head at its count. */
export const STEM_RENDERER = "stem";

/** The renderer name of one period of a swimmer plot: a bar from its start to its end, with an arrow where the patient goes on. */
export const PERIOD_RENDERER = "period";

/** The part of its lane that a period fills, its largest height, and the length of its arrow, which stays inside the margin of the plot. */
const PERIOD_SHARE = 0.6;
const PERIOD_MAX_PX = 24;
const PERIOD_ARROW_PX = 9;

/** The gap between two oncoprint cells, in pixels. */
export const CELL_GAP_PX = 1;

/**
 * The largest share of one cell band that the gap takes. A cohort of some hundred samples at a column width
 * gives a band near one pixel, and a full pixel of gap would erase each cell.
 */
const CELL_GAP_MAX_SHARE = 0.25;

/** The share of the ground height that the glyph of a class covers. The gray ground shows above and below it. */
export const CELL_GLYPH_SHARE = 0.6;

/** The radius of the head of a lollipop stem, in pixels. */
export const STEM_HEAD_RADIUS_PX = 3.5;

/** The runtime rounds the place of a mark, thus a head at a limit can be a part of a pixel past it. */
const ROUNDING_PX = 0.5;
const NO_EDGES: PlotEdges = {
    left: Number.NEGATIVE_INFINITY,
    right: Number.POSITIVE_INFINITY,
    top: Number.NEGATIVE_INFINITY,
    bottom: Number.POSITIVE_INFINITY,
};

/** The count of grid points of one violin outline. Each item of an outline holds one pair for each point. */
export const VIOLIN_GRID_POINTS = 64;

/** The half length of the cap at each bound of an error bar, in pixels. It is the half width of an arrow too. */
export const INTERVAL_CAP_PX = 4;

/** The length of the arrow at a clipped end of an interval, in pixels. */
export const INTERVAL_ARROW_PX = 6;

/** The stroke width of an error bar and of its caps, in pixels. */
const INTERVAL_STROKE_PX = 1.5;

/** The stroke width of the quartile line of a violin, in pixels. It reads as a thin box inside the outline. */
const INNER_STROKE_PX = 3;

/** The radius of the median point of a violin, in pixels. */
const INNER_POINT_RADIUS_PX = 2.5;

/** The opacity of a violin outline. The quartile line inside it stays readable. */
const OUTLINE_OPACITY = 0.75;

/** The first argument of a renderer: the JSON parameters that the series carries in `itemPayload`. */
export type RenderParams = {
    readonly itemPayload?: Readonly<Record<string, unknown>>;
    readonly plot?: PlotEdges;
};

/** The edges of the plot in pixels, with y down. */
export type PlotEdges = { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number };

/** The colors that a renderer draws its own marks with. `drawableOption` writes them into the `paint` of the payload. */
export type RenderPaint = { readonly ink: string; readonly guide: string; readonly ground: string };

function paintOf({ itemPayload }: RenderParams): RenderPaint {
    const paint = parseUnknownRecord(itemPayload?.paint);
    const { ink = CHART_INK, guide = GUIDE_LINE_COLOR, ground = CHART_GROUND } = paint ?? {};
    return { ink: textOf(ink), guide: textOf(guide), ground: textOf(ground) };
}

/** The part of the chart runtime that a renderer reads. `coord` and `size` give one number for each dimension. */
export type RenderApi = {
    value(dimension: number): number;
    coord(point: number[]): [number, number];
    size(delta: number[]): [number, number];
    visual(name: "color"): string;
};

/**
 * One graphic element that a renderer gives back to the chart runtime.
 *
 * The export hands the element to the chart runtime, which draws it from its own option type; the
 * intersection keeps the loose fields that the renderers and their shared test vector read, so one
 * value serves both readers with no cast at the handoff.
 */
export type RenderedElement = EchartsRenderItemReturn & {
    type: string;
    shape?: Record<string, unknown>;
    style?: Record<string, unknown>;
    children?: RenderedElement[];
};

/** One straight segment. */
function segment(x1: number, y1: number, x2: number, y2: number, stroke: string, width: number): RenderedElement {
    return { type: "line", shape: { x1, y1, x2, y2 }, style: { stroke, lineWidth: width } };
}

/**
 * Draw one interval.
 *
 * An item is `[x, y, low, high, axis, offset, mark, clipped]`. `axis` is `0` for an interval along x and `1`
 * for one along y. `offset` is a fraction of one category band, and it moves the interval over its own bar in a
 * grouped chart. `mark` is `0` for an error bar with two caps, and `1` for the inner mark of a violin: a
 * thick quartile line and one point at the median, which is the anchor `y`. `clipped` is optional: its bit `1`
 * marks a `low` that the axis clipped and its bit `2` a clipped `high`, and a clipped end draws an arrow in
 * place of its cap, as `forestplot` draws it.
 */
export function intervalRenderer(params: RenderParams, api: RenderApi): RenderedElement {
    const { ink, ground } = paintOf(params);
    const x = api.value(0);
    const y = api.value(1);
    const low = api.value(2);
    const high = api.value(3);
    const alongX = api.value(4) === 0;
    const offset = api.value(5);
    const inner = api.value(6) === 1;
    const clipped = api.value(7) || 0;
    const band = alongX ? api.size([0, 1])[1] : api.size([1, 0])[0];
    const shift = offset * band;
    const from = api.coord(alongX ? [low, y] : [x, low]);
    const to = api.coord(alongX ? [high, y] : [x, high]);
    const anchor = api.coord([x, y]);
    const fromX = alongX ? from[0] : from[0] + shift;
    const fromY = alongX ? from[1] + shift : from[1];
    const toX = alongX ? to[0] : to[0] + shift;
    const toY = alongX ? to[1] + shift : to[1];
    if (inner) {
        return {
            type: "group",
            children: [
                segment(fromX, fromY, toX, toY, ink, INNER_STROKE_PX),
                {
                    type: "circle",
                    shape: { cx: alongX ? anchor[0] : anchor[0] + shift, cy: alongX ? anchor[1] + shift : anchor[1], r: INNER_POINT_RADIUS_PX },
                    // The point stands on the quartile line, thus it takes the ground as its fill.
                    style: { fill: ground, stroke: ink, lineWidth: 1 },
                },
            ],
        };
    }
    const children = [segment(fromX, fromY, toX, toY, ink, INTERVAL_STROKE_PX)];
    const ends: Array<readonly [number, number, number, number, number]> = [
        [1, fromX, fromY, toX, toY],
        [2, toX, toY, fromX, fromY],
    ];
    for (const [bit, endX, endY, otherX, otherY] of ends) {
        if ((clipped & bit) !== 0) {
            children.push(...arrowHead(endX, endY, otherX, otherY, ink));
            continue;
        }
        children.push(
            alongX
                ? segment(endX, endY - INTERVAL_CAP_PX, endX, endY + INTERVAL_CAP_PX, ink, INTERVAL_STROKE_PX)
                : segment(endX - INTERVAL_CAP_PX, endY, endX + INTERVAL_CAP_PX, endY, ink, INTERVAL_STROKE_PX),
        );
    }
    return { type: "group", children };
}

/** The two strokes of an arrow at one end of an interval, open toward its other end. */
function arrowHead(endX: number, endY: number, otherX: number, otherY: number, ink: string): RenderedElement[] {
    const length = Math.hypot(endX - otherX, endY - otherY) || 1;
    const unitX = (endX - otherX) / length;
    const unitY = (endY - otherY) / length;
    const backX = endX - unitX * INTERVAL_ARROW_PX;
    const backY = endY - unitY * INTERVAL_ARROW_PX;
    return [
        segment(backX - unitY * INTERVAL_CAP_PX, backY + unitX * INTERVAL_CAP_PX, endX, endY, ink, INTERVAL_STROKE_PX),
        segment(backX + unitY * INTERVAL_CAP_PX, backY - unitX * INTERVAL_CAP_PX, endX, endY, ink, INTERVAL_STROKE_PX),
    ];
}

/**
 * Draw one violin outline.
 *
 * An item is `[c, yMin, yMax, offset, w1, y1, w2, y2, ...]` with one pair for each grid point. `c` is the
 * category index, `yMin` and `yMax` are the extent of the grid, and `offset` is a fraction of one band that
 * moves a grouped violin inside its band. Each pair is a half-width in band fractions and its grid value.
 * The outline runs up the right side and down the left side, thus the polygon closes on itself.
 */
export function outlineRenderer(_params: RenderParams, api: RenderApi): RenderedElement {
    const category = api.value(0);
    const band = api.size([1, 0])[0];
    const center = api.value(3) * band;
    const right: number[][] = [];
    const left: number[][] = [];
    for (let point = 0; point < VIOLIN_GRID_POINTS; point += 1) {
        const width = api.value(4 + 2 * point) * band;
        const at = api.coord([category, api.value(5 + 2 * point)]);
        right.push([at[0] + center + width, at[1]]);
        left.push([at[0] + center - width, at[1]]);
    }
    const color = api.visual("color");
    return {
        type: "polygon",
        shape: { points: right.concat(left.reverse()) },
        style: { fill: color, stroke: color, lineWidth: 1, opacity: OUTLINE_OPACITY },
    };
}

/**
 * Draw one oncoprint cell.
 *
 * An item is `[x, y, class]`, or `[x, y, class, second class]`. `x` and `y` are the places of the sample and the
 * gene on the two category axes, and `class` is the place of the alteration class in the `colors` list of the
 * payload, or `-1` for a cell with no alteration. Each cell draws the `ground` color of the payload over its band
 * less one gap. An altered cell adds one glyph in the color of its class: the width of the ground and a share of
 * its height, centered. Two classes share the glyph, the first one at the top. An app with an older harness reads
 * the first three values, thus `class` always names a class that the cell has.
 */
export function cellGlyphRenderer(params: RenderParams, api: RenderApi): RenderedElement {
    const payload = params.itemPayload ?? {};
    const colors = isUnknownArray(payload.colors) ? payload.colors : [];
    const ground = typeof payload.ground === "string" ? payload.ground : CHART_INK;
    const center = api.coord([api.value(0), api.value(1)]);
    const band = api.size([1, 1]);
    const width = band[0] - Math.min(CELL_GAP_PX, band[0] * CELL_GAP_MAX_SHARE);
    const height = band[1] - Math.min(CELL_GAP_PX, band[1] * CELL_GAP_MAX_SHARE);
    const children: RenderedElement[] = [
        { type: "rect", shape: { x: center[0] - width / 2, y: center[1] - height / 2, width, height }, style: { fill: ground } },
    ];
    // An option can come from outside, thus a color of another type draws nothing and is not converted.
    const first = colors[api.value(2)];
    const fills = typeof first === "string" ? [first, colors[api.value(3)]].filter((color) => typeof color === "string") : [];
    const glyph = height * CELL_GLYPH_SHARE;
    for (const [place, fill] of fills.entries()) {
        const part = glyph / fills.length;
        children.push({
            type: "rect",
            shape: { x: center[0] - width / 2, y: center[1] - glyph / 2 + place * part, width, height: part },
            style: { fill },
        });
    }
    return { type: "group", children };
}

/**
 * Draw one lollipop mutation.
 *
 * An item is `[x, y]`: the amino-acid position and the count. The stem is a thin gray line from the value `0`
 * to the count, and the head is one circle at the count in the color of the series. The payload can hold the radius and
 * the opacity of the head.
 *
 * The limits of a view can leave a part of it outside of the plot. A clip of the series would cut a head on the edge
 * in half, thus a stem beside the plot does not draw, and a stem past an edge draws to the edge with no head. A count under 0 goes down.
 */
export function stemRenderer(params: RenderParams, api: RenderApi): RenderedElement {
    const { ink, guide } = paintOf(params);
    const { itemPayload: { radiusPx, opacity } = {}, plot = NO_EDGES } = params;
    const x = api.value(0);
    const [across, floor] = api.coord([x, 0]);
    const [, head] = api.coord([x, api.value(1)]);
    const [top, bottom] = [plot.top - ROUNDING_PX, plot.bottom + ROUNDING_PX];
    const isBeside = across < plot.left - ROUNDING_PX || across > plot.right + ROUNDING_PX || Math.max(floor, head) < top || Math.min(floor, head) > bottom;
    if (isBeside) return { type: "group", children: [] };
    const inPlot = (y: number): number => Math.min(Math.max(y, plot.top), plot.bottom);
    const stem = segment(across, inPlot(floor), across, inPlot(head), guide, 1);
    if (head < top || head > bottom) return { type: "group", children: [stem] };
    return {
        type: "group",
        children: [
            stem,
            {
                type: "circle",
                shape: { cx: across, cy: head, r: typeof radiusPx === "number" ? radiusPx : STEM_HEAD_RADIUS_PX },
                style: { fill: api.visual("color"), stroke: ink, lineWidth: 0.5, opacity: typeof opacity === "number" ? opacity : 1 },
            },
        ],
    };
}

/**
 * Draw one period of a swimmer plot.
 *
 * An item is `[start, end, lane, goesOn]`. `lane` is the place of the patient on the category axis, and a `goesOn` of 1
 * puts an arrow at the end of the bar.
 */
export function periodRenderer(_params: RenderParams, api: RenderApi): RenderedElement {
    const from = api.coord([api.value(0), api.value(2)]);
    const to = api.coord([api.value(1), api.value(2)]);
    const height = Math.min(PERIOD_MAX_PX, api.size([0, 1])[1] * PERIOD_SHARE);
    const color = api.visual("color");
    // A period of one moment keeps a line that a person can see.
    const end = Math.max(from[0] + 1, to[0]);
    const [top, bottom] = [from[1] - height / 2, from[1] + height / 2];
    const tip = api.value(3) === 1 ? [[end + PERIOD_ARROW_PX, from[1]]] : [];
    const points = [[from[0], top], [end, top], ...tip, [end, bottom], [from[0], bottom]];
    return { type: "polygon", shape: { points }, style: { fill: color } };
}

/** One renderer function: the parameters of its series and the part of the runtime that it reads. */
export type ChartRenderer = (params: RenderParams, api: RenderApi) => RenderedElement;

/** One registered renderer: the name that a derived series states, and its function. */
export type ChartRendererEntry = {
    readonly name: string;
    readonly render: ChartRenderer;
};

/** The registered renderers. A renderer joins by one entry here, and `registerChartParts` registers it under its name. */
export const CHART_RENDERERS: readonly ChartRendererEntry[] = [
    { name: INTERVAL_RENDERER, render: intervalRenderer },
    { name: OUTLINE_RENDERER, render: outlineRenderer },
    { name: CELL_GLYPH_RENDERER, render: cellGlyphRenderer },
    { name: STEM_RENDERER, render: stemRenderer },
    { name: PERIOD_RENDERER, render: periodRenderer },
];

/**
 * The member of an option that holds the series of each export width, for a figure whose text the derivation
 * places itself.
 *
 * A name that the derivation places clears its neighbors at one plot size and one text size alone. Thus the
 * figure places its names again for the plot of each export, and the export takes the series of its width in
 * place of the page series of the same ids. The member is no field of the chart runtime, and the runtime
 * keeps an unknown member without a draw.
 */
export const SIZED_SERIES_MEMBER = "sizedSeries";

/** The series of each export width: the ids of the page series that they replace, and the series of each width. */
export type SizedSeries = {
    readonly ids: readonly string[];
    readonly widths: Readonly<Record<string, readonly unknown[]>>;
};

/**
 * The series of an option with the page series of the sized ids replaced by the series of one export width.
 * A width that the member does not hold keeps the page series.
 */
function sizedSeries(series: unknown, sized: unknown, widthPx: number): unknown {
    if (!Array.isArray(series)) return series;
    const fields = parseUnknownRecord(sized);
    if (fields === undefined) return series;
    const widths = parseUnknownRecord(fields.widths);
    const chosen = widths === undefined ? undefined : widths[String(widthPx)];
    const ids = isUnknownArray(fields.ids) ? fields.ids : undefined;
    if (ids === undefined || !isUnknownArray(chosen)) return series;
    const kept = series.filter((entry: unknown) => {
        const member = parseUnknownRecord(entry);
        return member === undefined || ids.indexOf(member.id) < 0;
    });
    return kept.concat(chosen);
}

/**
 * One axis, or one list of axes, with each gap that clears its text scaled to the text size of an export: the
 * name gap, and the offset of an axis past a column of text.
 */
function scaledAxes(axes: unknown, scale: number): unknown {
    if (Array.isArray(axes)) return axes.map((axis) => scaledAxes(axis, scale));
    const axisFields = parseUnknownRecord(axes);
    if (axisFields === undefined) return axes;
    const axis = { ...axisFields };
    if (typeof axis.nameGap === "number") axis.nameGap = axis.nameGap * scale;
    if (typeof axis.offset === "number") axis.offset = axis.offset * scale;
    const axisLabel = parseUnknownRecord(axis.axisLabel);
    if (axisLabel !== undefined && typeof axisLabel.fontSize === "number") axis.axisLabel = { ...axisLabel, fontSize: axisLabel.fontSize * scale };
    const nameTextStyle = parseUnknownRecord(axis.nameTextStyle);
    if (nameTextStyle !== undefined && typeof nameTextStyle.fontSize === "number")
        axis.nameTextStyle = { ...nameTextStyle, fontSize: nameTextStyle.fontSize * scale };
    return axis;
}

/**
 * One graphic element with its text scaled to the text size of an export, and the text of each child of a
 * group. A facet panel label is such an element, and the size legend is such a group.
 */
function scaledGraphic(element: unknown, scale: number): unknown {
    const out = parseUnknownRecord(element);
    if (out === undefined) return element;
    const style = parseUnknownRecord(out.style);
    if (style !== undefined && typeof style.fontSize === "number") out.style = { ...style, fontSize: style.fontSize * scale };
    if (isUnknownArray(out.children)) out.children = out.children.map((child: unknown) => scaledGraphic(child, scale));
    return out;
}

/** The width of one character of the chart text, as a share of the text size. The export guesses a label width with it. */
const CHARACTER_SHARE = 0.6;

/** The height of one line of the chart text, as a share of the text size. An upright category label takes one line along its axis. */
export const LABEL_LINE_SHARE = 1.3;

/** The share of the export width that the category labels of one x axis can fill. */
const LABEL_ROOM = 0.8;

/**
 * The label interval of an axis of upright category labels at one width and one text size: the count of labels that
 * the chart runtime skips after each label that it prints. The width holds one upright label for each line of text.
 * An axis of more categories prints the first label of each run that the width gives, and an axis that fits skips none.
 */
export function categoryInterval(count: number, textPx: number, widthPx: number): number {
    const fit = Math.max(1, Math.floor(widthPx / (textPx * LABEL_LINE_SHARE)));
    return count > fit ? Math.ceil(count / fit) - 1 : 0;
}

/**
 * One x axis of categories with its labels turned where they do not fit the width of the export, and its upright
 * labels thinned to the count that the width holds.
 *
 * The page turns the labels by their count. A column export is narrower, thus it turns the labels whose
 * longest name, at the export text size, passes the width of one category. A label that needs more than two
 * widths turns upright. An authored turn stays. The page thins its upright labels at the page width, thus the
 * export states the interval again at its own width and text size.
 */
function fittedCategories(axis: unknown, textPx: number, widthPx: number): unknown {
    const fields = parseUnknownRecord(axis);
    if (fields === undefined) return axis;
    const data = fields.data;
    if (fields.type !== "category" || !isUnknownArray(data) || data.length === 0) return axis;
    const label = parseUnknownRecord(fields.axisLabel) ?? {};
    let rotate = label.rotate;
    if (typeof rotate !== "number" || rotate === 0) {
        let longest = 0;
        for (const name of data) longest = Math.max(longest, textOf(name).length);
        const need = longest * textPx * CHARACTER_SHARE;
        const room = (widthPx * LABEL_ROOM) / data.length;
        if (need <= room) return axis;
        rotate = need > 2 * room ? 90 : 45;
    }
    const interval = rotate === 90 ? { interval: categoryInterval(data.length, textPx, widthPx * LABEL_ROOM) } : {};
    return { ...fields, axisLabel: { ...label, rotate, ...interval } };
}

/** With this many names for each line of text, two names cover each other and nobody reads them. */
const COVERED_NAMES = 2;

/**
 * The label interval of names that stand one under the other on a height. Names that a person can still read all print, also when
 * they stand close.
 */
function coveredInterval(lines: number, textPx: number, heightPx: number): number {
    const interval = categoryInterval(lines, textPx, heightPx * LABEL_ROOM);
    return interval < COVERED_NAMES ? 0 : interval;
}

/** One y axis of categories, thinned to the names that the height of its grid holds when they cover each other. */
function fittedRows(axis: unknown, grid: unknown, textPx: number, heightPx: number): unknown {
    const fields = parseUnknownRecord(axis);
    if (fields === undefined || fields.type !== "category" || !isUnknownArray(fields.data)) return axis;
    const label = parseUnknownRecord(fields.axisLabel) ?? {};
    // The runtime hides the names of such an axis itself, and a figure can hide its own texts with them.
    if (label.hideOverlap === true) return axis;
    // A figure can wrap a long name into more lines.
    const lines = fields.data.reduce((sum: number, name) => sum + textOf(name).split("\n").length, 0);
    const interval = coveredInterval(lines, textPx, gridSpan(grid, axis, "height", heightPx));
    return interval === 0 ? axis : { ...fields, axisLabel: { ...label, interval, showMinLabel: true, showMaxLabel: true } };
}

/** Each y axis of an option, with the names that its height holds. */
function fittedRowAxes(axes: unknown, grid: unknown, textPx: number, heightPx: number): unknown {
    if (!isUnknownArray(axes)) return fittedRows(axes, grid, textPx, heightPx);
    return axes.map((axis: unknown) => fittedRows(axis, grid, textPx, heightPx));
}

/** The count of the rows, or of the corners of a radar, whose names an export prints only in part. `undefined`: it leaves out no name. */
export function thinnedNames({ yAxis, grid, radar }: Record<string, unknown>, textPx: number, heightPx: number): number | undefined {
    const axes: readonly unknown[] = isUnknownArray(yAxis) ? yAxis : [yAxis];
    const thinned = axes.find((axis) => fittedRows(axis, grid, textPx, heightPx) !== axis);
    const names = thinned === undefined ? undefined : parseUnknownRecord(thinned)?.data;
    if (isUnknownArray(names)) return names.length;
    const corners = fittedCorners(radar, textPx, heightPx) === radar ? undefined : parseUnknownRecord(radar)?.indicator;
    return isUnknownArray(corners) ? corners.length : undefined;
}

/** A radar whose names cover each other, with the names that its two sides hold. The last corner stands beside the first one, thus its name can go. */
function fittedCorners(radar: unknown, textPx: number, heightPx: number): unknown {
    const fields = parseUnknownRecord(radar);
    if (fields === undefined || !isUnknownArray(fields.indicator)) return radar;
    const interval = coveredInterval(fields.indicator.length, textPx, 2 * heightPx);
    if (interval === 0) return radar;
    const indicator = fields.indicator.map((corner: unknown, place: number) =>
        place % (interval + 1) === 0 ? corner : { ...parseUnknownRecord(corner), name: "" },
    );
    return { ...fields, indicator };
}

/** The share of the scale band that one line of a scale title can fill. The rest keeps a gap to the plot. */
const SCALE_TITLE_ROOM = 0.8;

/**
 * The title of a still color scale, wrapped at its spaces into lines that fit the scale band.
 *
 * The chart runtime centers the title over the bar and lays the scale out at the right edge. A title wider
 * than the band pushes the scale box into the plot. The width of a line is the estimate of the export: each
 * character takes a fixed share of the text size. One word longer than a line stays whole.
 */
function wrappedTitle(title: string, textPx: number, widthPx: number): string {
    const perLine = Math.max(1, Math.floor((widthPx * COLOR_SCALE_BAND_PCT * SCALE_TITLE_ROOM) / 100 / (textPx * CHARACTER_SHARE)));
    const lines: string[] = [];
    let line = "";
    for (const word of title.split(" ")) {
        if (line === "") {
            line = word;
        } else if (line.length + 1 + word.length <= perLine) {
            line = `${line} ${word}`;
        } else {
            lines.push(line);
            line = word;
        }
    }
    if (line !== "") lines.push(line);
    return lines.join("\n");
}

/**
 * The width or the height in pixels of the grid that one axis draws in. A facet states them for each grid in percent of
 * the chart, and a chart of one grid spans the export.
 */
function gridSpan(grid: unknown, axis: unknown, side: "width" | "height", exportPx: number): number {
    const axisFields = parseUnknownRecord(axis);
    const place = axisFields !== undefined && typeof axisFields.gridIndex === "number" ? axisFields.gridIndex : 0;
    const entry = isUnknownArray(grid) ? grid[place] : grid;
    const span = parseUnknownRecord(entry)?.[side];
    if (typeof span === "string" && span.endsWith("%")) return (exportPx * Number.parseFloat(span)) / 100;
    if (typeof span === "number") return span;
    return exportPx;
}

/** One x axis, or each x axis of a facet, with its category labels fitted to the width of its own grid. */
function fittedAxes(axes: unknown, grid: unknown, textPx: number, widthPx: number): unknown {
    if (!Array.isArray(axes)) return fittedCategories(axes, textPx, gridSpan(grid, axes, "width", widthPx));
    return axes.map((axis: unknown) => fittedCategories(axis, textPx, gridSpan(grid, axis, "width", widthPx)));
}

/**
 * One continuous color map of an export, with its title wrapped into the band of the scale.
 *
 * The page prints the title and the upper end over the scale, one line each, and the lower end under it. The
 * export keeps the two ends and wraps the title into the band of the scale. The scale starts at the top of the
 * plot and stays short, thus its lower end never meets the labels of the x axis. A map that shows nothing, that
 * prints no end, or that draws pieces and no scale passes through.
 */
function stillScale(map: unknown, textPx: number, widthPx: number): unknown {
    const fields = parseUnknownRecord(map);
    if (fields === undefined) return map;
    const text = fields.text;
    if (fields.show === false || fields.type === "piecewise" || !Array.isArray(text) || typeof text[0] !== "string" || typeof text[1] !== "string") return map;
    const lines = text[0].split("\n");
    const upper = lines[lines.length - 1];
    const title = lines.slice(0, -1).join(" ");
    return {
        ...fields,
        top: STILL_SCALE_TOP,
        itemHeight: STILL_SCALE_LINES * textPx,
        text: [title === "" ? upper : `${wrappedTitle(title, textPx, widthPx)}\n${String(upper)}`, text[1]],
    };
}

/** The top of a still color scale, which is the top margin of the grid, and its length in lines of the text. */
const STILL_SCALE_TOP = "8%";
const STILL_SCALE_LINES = 8;

/** The height of the legend band of an export, in lines of its text. */
const LEGEND_BAND_LINES = 2.5;

/** The outer bounds mode of a facet panel: the labels of the panel stay inside the box of its grid. */
const PANEL_BOUNDS_MODE = "same";

/** The item gap of the legend in the theme, in pixels. Two lines of a legend that wraps stand one gap apart. */
const LEGEND_ITEM_GAP_PX = 16;

/** The line pitch of the legend text, and the height of the x title of a facet, as a share of the text size. */
const LEGEND_LINE_SHARE = 1.25;
const FACET_TITLE_SHARE = 1.6;

/** The padding of the legend box at each side, in pixels: the default of the chart runtime. */
const LEGEND_PADDING_PX = 5;

/**
 * The smallest share of its page height that the lowest row of facet panels keeps in an export. The single column
 * wraps a legend of many names into more lines than its height holds, thus such a legend draws in one line that
 * scrolls, and the panels keep their room.
 */
const PANEL_MIN_SHARE = 0.5;

/**
 * The height of the band of a bottom legend of some lines, in pixels: one line pitch and one item gap for each
 * line, and one text size under the lowest line.
 */
function legendBand(lines: number, textPx: number): number {
    return Math.round(lines * (textPx * LEGEND_LINE_SHARE + LEGEND_ITEM_GAP_PX) + textPx);
}

/**
 * The count of lines of a horizontal legend at one width. An entry is the icon of the text size, the gap of
 * five pixels to its text, and the text. The entries fill each line in order, one item gap apart. The names
 * are the data of the legend, or else the name of each series in order of first appearance.
 */
function legendLines(option: Record<string, unknown>, textPx: number, widthPx: number): number {
    const legend = parseUnknownRecord(option.legend);
    if (legend === undefined) return 0;
    const names: string[] = [];
    if (isUnknownArray(legend.data)) {
        for (const entry of legend.data) {
            const fields = parseUnknownRecord(entry);
            const name = fields === undefined ? entry : fields.name;
            if (typeof name === "string") names.push(name);
        }
    } else if (Array.isArray(option.series)) {
        for (const series of option.series) {
            const name = parseUnknownRecord(series)?.name;
            if (typeof name === "string" && name !== "" && names.indexOf(name) < 0) names.push(name);
        }
    }
    const room = widthPx - 2 * LEGEND_PADDING_PX;
    let lines = names.length === 0 ? 0 : 1;
    let used = 0;
    for (const name of names) {
        const entry = textPx + 5 + name.length * textPx * CHARACTER_SHARE;
        if (used > 0 && used + LEGEND_ITEM_GAP_PX + entry > room) {
            lines += 1;
            used = entry;
        } else {
            used = used > 0 ? used + LEGEND_ITEM_GAP_PX + entry : entry;
        }
    }
    return lines;
}

/**
 * A facet with its lowest row of panels and its x title held above the band of a bottom legend.
 *
 * The page reserves the legend band in percent of its body, and a narrow export wraps the legend into more
 * lines than that band holds. The lowest row of panels then ends its boxes over the x title, and the x title
 * sits on the band. Each row of panels gives an equal part of the lost height, thus each panel keeps one
 * height. A row moves up by the parts of the rows over it, and the label of each panel moves with its row, thus
 * the label keeps its gap over the panel. A legend whose lines leave each panel under `PANEL_MIN_SHARE` of its
 * height draws in one line that scrolls.
 */
function facetOverLegend(option: Record<string, unknown>, textPx: number, widthPx: number, heightPx: number): void {
    const grids: unknown[] = Array.isArray(option.grid) ? option.grid : [];
    const title = Math.round(textPx * FACET_TITLE_SHARE);
    const tops: number[] = [];
    let lowest = 0;
    let height = 0;
    for (const grid of grids) {
        const bottom = panelBottom(grid);
        if (bottom <= 0) continue;
        const fields = parseUnknownRecord(grid);
        if (fields === undefined) continue;
        const top = Number.parseFloat(textOf(fields.top));
        if (tops.indexOf(top) < 0) tops.push(top);
        if (bottom <= lowest) continue;
        lowest = bottom;
        height = Number.parseFloat(textOf(fields.height));
    }
    tops.sort((a, b) => a - b);
    const partOf = (legendPx: number): number => Math.max(0, lowest - ((heightPx - legendPx - title) / heightPx) * 100) / tops.length;
    const lines = legendLines(option, textPx, widthPx);
    let band = legendBand(lines, textPx);
    if (lines > 1 && partOf(band) > height * (1 - PANEL_MIN_SHARE)) {
        option.legend = { ...parseUnknownRecord(option.legend), type: "scroll" };
        band = legendBand(1, textPx);
    }
    const part = partOf(band);
    // The row of a panel label is the first row whose panels start at or under the label.
    const rowOf = (top: number): number => tops.findIndex((rowTop) => rowTop >= top);
    const moved = (value: number, row: number): string => `${Math.round((value - row * part) * 1e4) / 1e4}%`;
    if (part > 0) {
        option.grid = grids.map((grid: unknown) => {
            if (panelBottom(grid) <= 0) return grid;
            const fields = parseUnknownRecord(grid);
            if (fields === undefined) return grid;
            const top = Number.parseFloat(textOf(fields.top));
            return { ...fields, top: moved(top, tops.indexOf(top)), height: `${Math.round((Number.parseFloat(textOf(fields.height)) - part) * 1e4) / 1e4}%` };
        });
    }
    if (Array.isArray(option.graphic)) {
        option.graphic = option.graphic.map((element: unknown) => {
            const fields = parseUnknownRecord(element);
            if (fields === undefined) return element;
            if (fields.bottom !== undefined) return { ...fields, bottom: band };
            const top = typeof fields.top === "string" && fields.top.endsWith("%") ? Number.parseFloat(fields.top) : Number.NaN;
            const row = Number.isFinite(top) && part > 0 ? rowOf(top) : -1;
            return row > 0 ? { ...fields, top: moved(top, row) } : element;
        });
    }
}

/** The bottom edge of one facet panel, in percent of the chart, or 0 for a grid that is no facet panel. */
function panelBottom(grid: unknown): number {
    const fields = parseUnknownRecord(grid);
    if (fields === undefined) return 0;
    if (fields.outerBoundsMode !== PANEL_BOUNDS_MODE || typeof fields.top !== "string" || typeof fields.height !== "string") return 0;
    return Number.parseFloat(fields.top) + Number.parseFloat(fields.height);
}

/** True when an option lays out facet panels over a bottom legend. */
function holdsFacetLegend(option: Record<string, unknown>): boolean {
    const legend = parseUnknownRecord(option.legend);
    const bottom = legend !== undefined && legend.show !== false && legend.bottom !== undefined;
    return bottom && Array.isArray(option.grid) && option.grid.some((grid: unknown) => panelBottom(grid) > 0);
}

/** True when an option draws a legend along the bottom edge of a grid of one panel. */
function holdsBottomLegend(option: Record<string, unknown>): boolean {
    const legend = parseUnknownRecord(option.legend);
    const bottom = legend !== undefined && legend.show !== false && legend.bottom !== undefined;
    return bottom && option.xAxis !== undefined && !Array.isArray(option.grid);
}

/**
 * The option of one export at one text size.
 *
 * An export is a still figure. Thus it carries no tooltip, no toolbox, and no animation. The theme of the
 * export sets the text size, and the gap between an axis and its name, and the label of a facet panel, scale
 * with the text. The copy leaves the input as it is, thus the page keeps its own option.
 *
 * A column export is short and narrow. Thus the grid of a chart with a bottom legend holds its labels and its
 * names above a band of the legend height, and the panels of a facet end over the band of the legend lines
 * that the export width gives. The category labels turn where they do not fit the width, and a color scale
 * prints its ends as static text. A grid that contains its labels contains its names too.
 */
export function exportOption(option: Record<string, unknown>, textPx: number, widthPx: number, heightPx: number): Record<string, unknown> {
    const scale = textPx / CHART_PAGE_TEXT_PX;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(option)) {
        if (key === "tooltip" || key === "toolbox" || key === SIZED_SERIES_MEMBER) continue;
        out[key] = option[key];
    }
    if (out.series !== undefined) out.series = sizedSeries(out.series, option[SIZED_SERIES_MEMBER], widthPx);
    out.animation = false;
    if (out.xAxis !== undefined) out.xAxis = scaledAxes(out.xAxis, scale);
    if (out.yAxis !== undefined) out.yAxis = scaledAxes(out.yAxis, scale);
    if (Array.isArray(out.graphic)) out.graphic = out.graphic.map((element: unknown) => scaledGraphic(element, scale));
    if (out.xAxis !== undefined) out.xAxis = fittedAxes(out.xAxis, out.grid, textPx, widthPx);
    if (out.yAxis !== undefined) out.yAxis = fittedRowAxes(out.yAxis, out.grid, textPx, heightPx);
    if (out.radar !== undefined) out.radar = fittedCorners(out.radar, textPx, heightPx);
    if (Array.isArray(out.visualMap)) out.visualMap = out.visualMap.map((map: unknown) => stillScale(map, textPx, widthPx));
    else if (out.visualMap !== undefined) out.visualMap = stillScale(out.visualMap, textPx, widthPx);
    const gridFields = parseUnknownRecord(out.grid);
    if (gridFields !== undefined && gridFields.containLabel === true) {
        // The legacy containment holds the labels alone, and a name at the edge of a short export is cut.
        out.grid = { ...gridFields, containLabel: false, outerBoundsMode: "auto", outerBoundsContain: "all" };
    } else if (!Array.isArray(out.grid) && hasRotatedCategoryAxis(out.xAxis)) {
        // Rotated x-axis labels extend past `left: "10%"` unless ECharts fits the grid box inside the canvas.
        out.grid = { ...gridFields, outerBoundsMode: "same", outerBoundsContain: "all" };
    }
    if (holdsBottomLegend(out)) {
        const grid = parseUnknownRecord(out.grid) ?? {};
        const mode = typeof grid.outerBoundsMode === "string" ? grid.outerBoundsMode : "auto";
        let legendPx = Math.round(textPx * LEGEND_BAND_LINES);
        if (mode === "same") {
            const needed = legendBand(legendLines(out, textPx, widthPx), textPx);
            const maxLegendPx = Math.floor(heightPx * (1 - PANEL_MIN_SHARE));
            if (needed > maxLegendPx) {
                out.legend = { ...parseUnknownRecord(out.legend), type: "scroll" };
                legendPx = Math.min(legendBand(1, textPx), maxLegendPx);
            } else {
                legendPx = needed;
            }
        }
        const next: Record<string, unknown> = {
            ...grid,
            outerBoundsMode: mode,
            outerBounds: { left: 0, right: 0, top: 0, bottom: legendPx },
        };
        if (mode === "same") next.bottom = legendPx;
        out.grid = next;
    }
    if (holdsFacetLegend(out)) facetOverLegend(out, textPx, widthPx, heightPx);
    return out;
}

function hasRotatedCategoryAxis(axes: unknown): boolean {
    const list = Array.isArray(axes) ? axes : [axes];
    return list.some((axis) => {
        const fields = parseUnknownRecord(axis);
        const rotate = parseUnknownRecord(fields?.axisLabel)?.rotate;
        return fields?.type === "category" && typeof rotate === "number" && rotate !== 0;
    });
}
