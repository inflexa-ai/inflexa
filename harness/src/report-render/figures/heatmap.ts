/**
 * The heatmap: a matrix of one value over the pairs of two category columns, with annotation strips.
 *
 * The canonical expression heatmap is the pheatmap and ComplexHeatmap figure: the genes down the y axis in the
 * order of the run, the samples along x, a z-score on a diverging ramp symmetric at zero, and one strip of
 * category colors over the matrix for each covariate of the samples, with a legend for each strip. The cells
 * stand apart by a thin white gap, and the axes draw no line. A matrix of many samples hides its sample names,
 * and the axis title states the count of samples in their place.
 *
 * A distance matrix draws on the sequential ramp, whose dark end is the low value. Thus the diagonal of zero
 * distance draws dark, and two far samples draw light, as the DESeq2 sample-distance figure draws them.
 *
 * The run gives the order of each axis through the `orderBy` of its channel, or through the tree of the axis.
 * A tree is the edge table of a clustering. The axis takes its depth-first leaf order, and the figure draws it
 * as a dendrogram of elbows: the tree of x above the strips, and the tree of y at the left of the row names.
 *
 * A pair of categories holds one value. A repeated pair is a refusal, and never a silent sum. A track column
 * holds one value for each x category, and a category with two values is a refusal.
 *
 * pheatmap names each row. Thus a matrix of more rows than the default body holds at one line of text each
 * states a taller body, up to the largest body. A taller body grows the column exports in the same ratio.
 * Past the largest body, and in a column export whose rows are shorter than a line of text, a row name that
 * overlaps its neighbor hides.
 */

import { err, ok, type Result } from "neverthrow";

import { channelColumn, channelOrder, channelTransform, type ChartBlock, type ChartChannel } from "../../contracts/report-blocks.js";
import { declaredForColumn } from "../../contracts/report-reference.js";
import type { Cell, ChartRow, EchartOption } from "../chart.js";
import { CHART_BODY_PX, CHART_BODY_MAX_PX, CHART_INK, CHART_PAGE_TEXT_PX, CHART_SLOT_LIMIT, COLOR_SCALE_BAND_PCT, MUTED_CHART_COLOR } from "../design.js";
import type { RenderProblem } from "../types.js";
import { shortText } from "../view-facts.js";
import {
    axisNameFields,
    categoricalPalette,
    categoryAxisTitle,
    categoryName,
    categoryTexts,
    chartProblem,
    colorScale,
    columnPresent,
    continuousScale,
    orderQuickCategories,
    SERIES_ROWS_MEMBER,
    toNumber,
    transformColumn,
    valueAxisTitle,
    withFigureBody,
    Y_AXIS_NAME_GAP,
} from "./common.js";
import { checkTree, type CheckedTree } from "./dendrogram.js";
import type { FigureContext, FigureModule } from "./index.js";

/** The count of x categories past which the matrix hides the x labels and states the count in the axis title. */
export const HEATMAP_LABEL_LIMIT = 40;

/** The white gap between two cells, in pixels. */
export const HEATMAP_CELL_GAP_PX = 1;

/** The height of one annotation strip, in pixels. */
export const HEATMAP_STRIP_PX = 12;

/** The height of one line of the strip legends, and the gap between the band of the legends and the strips, in pixels. */
export const TRACK_LEGEND_LINE_PX = 24;
export const TRACK_BAND_GAP_PX = 14;

/** The gap over the legends, and between the strips and the matrix, in pixels. */
const TRACK_GAP_PX = 6;

/** The height of one matrix row on the page, in pixels: one line of the page text with a gap. */
export const HEATMAP_ROW_PX = 16;

/** The top margin of a matrix with no strip, in pixels: the top margin of the layout discipline on the default body. */
const PLAIN_TOP_PX = 32;

/**
 * The band under a matrix in a taller body, in pixels: the axis title and its gap, and one line of level
 * labels. A turned label adds its turned length.
 */
const TITLE_BAND_PX = 44;
const LEVEL_LABEL_PX = 18;

/** The count of x categories past which the layout discipline turns the x labels 45 degrees, and past which 90. */
const TURN_45_COUNT = 10;
const TURN_90_COUNT = 20;

/** The right margin of the grid beside the color scale. */
const COLOR_SCALE_GRID_RIGHT = `${COLOR_SCALE_BAND_PCT}%`;

/**
 * The width of one character of a row label, as a share of the text size. The left margin of a matrix with
 * strips holds its longest row label, thus the strips and the matrix start at one edge.
 */
const LABEL_CHARACTER_SHARE = 0.6;
const LABEL_MARGIN_MIN_PX = 40;
const LABEL_MARGIN_PAD_PX = 16;

/** The size of one entry of a strip legend, in pixels. */
const TRACK_LEGEND_ITEM_PX = 10;

/** The depth of the band of one dendrogram, in pixels: the height of the tree of x, and the width of the tree of y. */
export const DENDROGRAM_BAND_PX = 48;

/** The gap between the leaves of a dendrogram and the strips, the matrix, or the row names, in pixels. */
const DENDROGRAM_GAP_PX = 4;

/** The top margin over the tree of x where no strip legend sits above it, and the margin at the left of the tree of y, in pixels. */
const DENDROGRAM_TOP_PX = 12;
const DENDROGRAM_SIDE_PX = 8;

/** The width of a dendrogram branch, in pixels. */
const DENDROGRAM_LINE_PX = 1;

/** The axis parts that the matrix hides: the line and the ticks. */
const LINELESS_AXIS: EchartOption = { axisLine: { show: false }, axisTick: { show: false } };

/** The heatmap. */
export const HEATMAP_FIGURE: FigureModule = {
    reads: new Set(["x", "y", "value", "tracks", "trees"]),
    derive: deriveHeatmap,
};

/** The plain column of one category channel of the matrix. A transform would make its categories numbers, thus it refuses. */
function categoryColumn(
    block: ChartBlock,
    rows: readonly ChartRow[],
    context: FigureContext,
    member: "x" | "y",
    channel: ChartChannel,
): Result<string, RenderProblem> {
    if (channelTransform(channel) !== undefined) {
        return err(chartProblem(block.id, `The "${member}" channel of the heatmap names categories, thus it takes no transform.`));
    }
    return present(block.id, rows, context, channelColumn(channel));
}

/** The column, where one row at least holds it. A table with no row holds each column. */
function present(blockId: string, rows: readonly ChartRow[], context: FigureContext, column: string): Result<string, RenderProblem> {
    if (rows.length > 0 && !columnPresent(column, rows, context.columns)) {
        return err(chartProblem(blockId, `The column "${column}" is absent from every row.`));
    }
    return ok(column);
}

/** The key of one pair. The key carries the type of each cell, thus the number `1` and the text `"1"` stay two categories. */
function pairKey(xCell: Cell | undefined, yCell: Cell | undefined): string {
    const key = cellKey(xCell);
    return `${key.length}:${key} ${cellKey(yCell)}`;
}

/** The key of one cell. */
function cellKey(cell: Cell | undefined): string {
    return `${typeof cell}:${String(cell)}`;
}

function deriveHeatmap(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const encoding = block.encoding ?? {};
    const xChannel = encoding.x;
    const yChannel = encoding.y;
    const valueChannel = encoding.value;
    if (xChannel === undefined) {
        return err(chartProblem(block.id, 'The heatmap chart needs a column for the "x" channel.'));
    }
    if (yChannel === undefined) {
        return err(chartProblem(block.id, 'The heatmap chart needs a column for the "y" channel.'));
    }
    if (valueChannel === undefined) {
        return err(chartProblem(block.id, 'The heatmap chart needs a column for the "value" channel.'));
    }
    if (channelOrder(valueChannel) !== undefined) {
        return err(chartProblem(block.id, 'The "value" channel draws no category axis, thus it takes no "orderBy".'));
    }
    const x = categoryColumn(block, rows, context, "x", xChannel);
    if (x.isErr()) return err(x.error);
    const y = categoryColumn(block, rows, context, "y", yChannel);
    if (y.isErr()) return err(y.error);
    const valueColumn = present(block.id, rows, context, channelColumn(valueChannel));
    if (valueColumn.isErr()) return err(valueColumn.error);
    const transform = channelTransform(valueChannel);
    const valueName = transform === undefined ? valueColumn.value : `${transform}(${valueColumn.value})`;
    const values = transform === undefined ? rows.map((row) => toNumber(row[valueColumn.value])) : transformColumn(rows, valueColumn.value, transform);

    const xOrdered = axisOrder(block, rows, context, "x", x.value, xChannel);
    if (xOrdered.isErr()) return err(xOrdered.error);
    const yOrdered = axisOrder(block, rows, context, "y", y.value, yChannel);
    if (yOrdered.isErr()) return err(yOrdered.error);
    const xCategories = xOrdered.value.order;
    const yCategories = yOrdered.value.order;
    const xTree = xOrdered.value.tree;
    const yTree = yOrdered.value.tree;
    const slots = xCategories.length * yCategories.length;
    if (slots > CHART_SLOT_LIMIT) {
        return err(
            chartProblem(
                block.id,
                `The chart holds ${xCategories.length} categories and ${yCategories.length} groups, thus ${slots} slots. A chart holds ${CHART_SLOT_LIMIT} slots at most, thus a table of fewer categories or fewer groups serves the reader.`,
            ),
        );
    }

    const cells = new Map<string, number>();
    for (const [index, row] of rows.entries()) {
        const key = pairKey(row[x.value], row[y.value]);
        if (cells.has(key)) {
            return err(chartProblem(block.id, `The heatmap holds the pair (${String(row[x.value])}, ${String(row[y.value])}) more than one time.`));
        }
        cells.set(key, index);
    }
    const data: (number | null)[][] = [];
    const finite: number[] = [];
    const rowsOfCell: Uint32Array[] | undefined = context.counted === true ? [] : undefined;
    for (let xi = 0; xi < xCategories.length; xi++) {
        for (let yi = 0; yi < yCategories.length; yi++) {
            const index = cells.get(pairKey(xCategories[xi], yCategories[yi]));
            const value = index === undefined ? null : (values[index] ?? null);
            data.push([xi, yi, value]);
            if (value !== null) finite.push(value);
            rowsOfCell?.push(index === undefined ? new Uint32Array() : Uint32Array.of(index));
        }
    }

    const xTexts = categoryTexts(xCategories);
    const yTexts = categoryTexts(yCategories);
    const hidden = xCategories.length > HEATMAP_LABEL_LIMIT;
    const xTitle = hidden
        ? `${categoryAxisTitle(context.labels, x.value) ?? categoryName(x.value)} (n = ${xCategories.length})`
        : categoryAxisTitle(context.labels, x.value);
    const xAxis: EchartOption = {
        type: "category",
        data: xTexts,
        ...axisNameFields("x", xTitle),
        ...LINELESS_AXIS,
        axisLabel: hidden ? { show: false } : undefined,
    };
    const yAxis: EchartOption = {
        type: "category",
        // The runtime draws the first category of a y axis at the origin. The inverted axis puts the first row
        // of the order at the top, thus the matrix reads down as the run ordered it.
        inverse: true,
        data: yTexts,
        ...axisNameFields("y", categoryAxisTitle(context.labels, y.value)),
        ...LINELESS_AXIS,
        // A matrix of many rows holds more names than its height fits. The runtime then shows each name that
        // clears its neighbor, and never draws two names over each other.
        axisLabel: { hideOverlap: true },
    };
    const scaleMap: EchartOption = {
        type: "continuous",
        ...colorScale(continuousScale(finite), valueAxisTitle(context.labels, valueName), valueName, declaredForColumn(context.meanings, valueColumn.value)),
    };
    const matrix: EchartOption = {
        type: "heatmap",
        itemStyle: { borderColor: "#ffffff", borderWidth: HEATMAP_CELL_GAP_PX },
        data,
        [SERIES_ROWS_MEMBER]: rowsOfCell,
    };

    const tracks = encoding.tracks ?? [];
    const band = underBand(xTexts, hidden);
    if (tracks.length === 0 && xTree === undefined && yTree === undefined) {
        const body = PLAIN_TOP_PX + yCategories.length * HEATMAP_ROW_PX + band;
        if (body <= CHART_BODY_PX) {
            return ok({ xAxis, yAxis, visualMap: scaleMap, series: [matrix], grid: { right: COLOR_SCALE_GRID_RIGHT } });
        }
        return ok(
            withFigureBody(
                {
                    xAxis,
                    yAxis,
                    visualMap: scaleMap,
                    series: [matrix],
                    grid: { right: COLOR_SCALE_GRID_RIGHT, top: PLAIN_TOP_PX, bottom: bandShare(band, body) },
                },
                body,
            ),
        );
    }
    const strips = trackStrips(block, rows, context, x.value, xCategories, tracks);
    if (strips.isErr()) return err(strips.error);

    const titles = strips.value.map((strip) => strip.title);
    let longest = 0;
    for (const name of [...yTexts, ...titles]) longest = Math.max(longest, name.length);
    const labelMargin = Math.max(LABEL_MARGIN_MIN_PX, Math.round(longest * CHART_PAGE_TEXT_PX * LABEL_CHARACTER_SHARE) + LABEL_MARGIN_PAD_PX);
    // The tree of y sits at the left of the row names, and a y title sits between the tree and the names.
    const yTitled = yAxis.name !== undefined;
    const yTreeBand =
        yTree === undefined ? 0 : DENDROGRAM_SIDE_PX + DENDROGRAM_BAND_PX + DENDROGRAM_GAP_PX + (yTitled ? CHART_PAGE_TEXT_PX + Y_AXIS_NAME_GAP : 0);
    const left = yTreeBand + labelMargin;
    const headTop =
        tracks.length > 0 ? TRACK_GAP_PX + tracks.length * TRACK_LEGEND_LINE_PX + TRACK_BAND_GAP_PX : xTree !== undefined ? DENDROGRAM_TOP_PX : PLAIN_TOP_PX;
    const stripTop = headTop + (xTree === undefined ? 0 : DENDROGRAM_BAND_PX + DENDROGRAM_GAP_PX);
    const matrixTop = tracks.length > 0 ? stripTop + tracks.length * HEATMAP_STRIP_PX + TRACK_GAP_PX : stripTop;
    const body = matrixTop + yCategories.length * HEATMAP_ROW_PX + band;
    const tall = body > CHART_BODY_PX;
    const bottom = tall ? bandShare(band, body) : hidden ? "12%" : xCategories.length > TURN_45_COUNT ? "25%" : "20%";
    const palette = categoricalPalette(strips.value.reduce((sum, strip) => sum + strip.values.length, 0));

    const stripSeries: EchartOption[] = [];
    const legends: EchartOption[] = [];
    let offset = 0;
    for (const [place, strip] of strips.value.entries()) {
        stripSeries.push({
            type: "heatmap",
            name: strip.title,
            xAxisIndex: 1,
            yAxisIndex: 1,
            itemStyle: { borderColor: "#ffffff", borderWidth: HEATMAP_CELL_GAP_PX },
            data: strip.codes.flatMap((code, xi) => (code === null ? [] : [[xi, place, code]])),
        });
        legends.push({
            type: "piecewise",
            seriesIndex: 1 + place,
            dimension: 2,
            orient: "horizontal",
            // Beside a tree of y, the legends start over the row names, thus a column export holds each entry.
            left: yTree === undefined ? left : yTreeBand,
            top: TRACK_GAP_PX + place * TRACK_LEGEND_LINE_PX,
            itemWidth: TRACK_LEGEND_ITEM_PX,
            itemHeight: TRACK_LEGEND_ITEM_PX,
            selectedMode: false,
            showLabel: true,
            text: [strip.title],
            // The strips share one palette, and a value past its end takes the muted color.
            pieces: strip.values.map((value, code) => ({ value: code, label: categoryName(value), color: palette[offset + code] ?? MUTED_CHART_COLOR })),
        });
        offset += strip.values.length;
    }
    // Beside a tree of y, each row name starts at the leaves. An export draws its text smaller than the page,
    // thus a name that ends at the matrix would leave a gap between the leaves and the names.
    const leafLabels: EchartOption = yTree === undefined ? {} : { axisLabel: { hideOverlap: true, align: "left", margin: labelMargin } };
    const grid: EchartOption[] = [{ left, right: COLOR_SCALE_GRID_RIGHT, top: matrixTop, bottom }];
    const xAxes: EchartOption[] = [xAxis];
    const yAxes: EchartOption[] = [{ ...yAxis, ...leafLabels }];
    if (tracks.length > 0) {
        grid.push({ left, right: COLOR_SCALE_GRID_RIGHT, top: stripTop, height: tracks.length * HEATMAP_STRIP_PX });
        xAxes.push({ type: "category", gridIndex: 1, data: xTexts, ...LINELESS_AXIS, axisLabel: { show: false } });
        yAxes.push({ type: "category", gridIndex: 1, inverse: true, data: titles, ...LINELESS_AXIS, ...leafLabels });
    }
    const treeSeries: EchartOption[] = [];
    if (xTree !== undefined) {
        const index = grid.length;
        grid.push({ left, right: COLOR_SCALE_GRID_RIGHT, top: headTop, height: DENDROGRAM_BAND_PX });
        xAxes.push(leafAxis(index, xCategories.length, false));
        yAxes.push(heightAxis(index, xTree.height, false));
        treeSeries.push(dendrogramSeries(index, xTree, "x"));
    }
    if (yTree !== undefined) {
        const index = grid.length;
        grid.push({ left: DENDROGRAM_SIDE_PX, width: DENDROGRAM_BAND_PX, top: matrixTop, bottom });
        xAxes.push(heightAxis(index, yTree.height, true));
        yAxes.push(leafAxis(index, yCategories.length, true));
        treeSeries.push(dendrogramSeries(index, yTree, "y"));
    }
    const framed: EchartOption = {
        grid,
        xAxis: xAxes,
        yAxis: yAxes,
        visualMap: [{ ...scaleMap, seriesIndex: 0 }, ...legends],
        series: [matrix, ...stripSeries, ...treeSeries],
        legend: { show: false },
    };
    return ok(tall ? withFigureBody(framed, body) : framed);
}

/**
 * The categories of one axis in their order, and the checked tree of the axis where the block binds one.
 *
 * A tree gives the leaf order, thus an `orderBy` on the same axis names a second order, and it refuses.
 */
function axisOrder(
    block: ChartBlock,
    rows: readonly ChartRow[],
    context: FigureContext,
    axis: "x" | "y",
    column: string,
    channel: ChartChannel,
): Result<{ order: ReadonlyArray<Cell | undefined>; tree?: CheckedTree }, RenderProblem> {
    const tree = context.trees?.[axis];
    const declared = channelOrder(channel);
    if (tree !== undefined && declared !== undefined) {
        return err(chartProblem(block.id, `The ${axis} axis takes the leaf order of its tree, thus the "${axis}" channel takes no "orderBy".`));
    }
    const categories = orderQuickCategories(block.id, rows, column, declared);
    if (categories.isErr()) return err(categories.error);
    if (tree === undefined) return ok({ order: categories.value });
    return checkTree(block.id, axis, tree, categories.value).map((checked) => ({ order: checked.order, tree: checked }));
}

/**
 * The hidden value axis of a dendrogram along the categories of the matrix. A category axis draws category `i`
 * at the middle of band `i`, thus a range of half a band past each end puts each leaf under its column or
 * beside its row. The tree of y reads down, as the matrix reads down.
 */
function leafAxis(gridIndex: number, count: number, inverse: boolean): EchartOption {
    return { type: "value", gridIndex, min: -0.5, max: count - 0.5, inverse: inverse ? true : undefined, show: false };
}

/** The hidden value axis of the heights of a dendrogram. The tree of y turns it, thus the root sits at the left and the leaves face the row names. */
function heightAxis(gridIndex: number, height: number, inverse: boolean): EchartOption {
    return { type: "value", gridIndex, min: 0, max: height > 0 ? height : 1, inverse: inverse ? true : undefined, show: false };
}

/** The branches of one dendrogram: one elbow of lines for each edge, in the order of the tree table. */
function dendrogramSeries(gridIndex: number, tree: CheckedTree, axis: "x" | "y"): EchartOption {
    return {
        type: "lines",
        coordinateSystem: "cartesian2d",
        xAxisIndex: gridIndex,
        yAxisIndex: gridIndex,
        polyline: true,
        silent: true,
        clip: false,
        lineStyle: { color: CHART_INK, width: DENDROGRAM_LINE_PX, opacity: 1 },
        data: tree.elbows.map((elbow) => ({ coords: axis === "x" ? elbow.map((point) => [point[0], point[1]]) : elbow.map((point) => [point[1], point[0]]) })),
    };
}

/**
 * The band under the matrix of a taller body, in pixels: the axis title, and the x labels as the layout
 * discipline turns them. A hidden label takes no room.
 */
function underBand(xTexts: readonly string[], hidden: boolean): number {
    if (hidden) return TITLE_BAND_PX;
    if (xTexts.length <= TURN_45_COUNT) return TITLE_BAND_PX + LEVEL_LABEL_PX;
    let longest = 0;
    for (const text of xTexts) longest = Math.max(longest, text.length);
    const length = longest * CHART_PAGE_TEXT_PX * LABEL_CHARACTER_SHARE;
    return TITLE_BAND_PX + Math.ceil(xTexts.length <= TURN_90_COUNT ? length * Math.SQRT1_2 : length);
}

/** The band under the matrix as a share of the body, which stops at the largest body. */
function bandShare(band: number, body: number): string {
    return `${Math.round((band / Math.min(body, CHART_BODY_MAX_PX)) * 1e6) / 1e4}%`;
}

/** One annotation strip: its title, its categories in order, and the place of the category of each x category. */
type TrackStrip = {
    readonly title: string;
    readonly values: readonly Cell[];
    readonly codes: readonly (number | null)[];
};

/**
 * The strip of each track column. The categories of a strip take the order in which the x axis meets them.
 * An x category that no row gives a value draws no cell in the strip. A track with no value for any x category
 * refuses, because its legend would hold no entry, and the runtime then draws a legend of number ranges.
 */
function trackStrips(
    block: ChartBlock,
    rows: readonly ChartRow[],
    context: FigureContext,
    xColumn: string,
    xCategories: ReadonlyArray<Cell | undefined>,
    tracks: readonly string[],
): Result<TrackStrip[], RenderProblem> {
    const strips: TrackStrip[] = [];
    for (const track of tracks) {
        const column = present(block.id, rows, context, track);
        if (column.isErr()) return err(column.error);
        const held = new Map<string, Cell>();
        for (const row of rows) {
            const category = row[xColumn];
            const value = row[track];
            if (category === undefined || value === undefined || value === "") continue;
            const key = cellKey(category);
            const prior = held.get(key);
            if (prior !== undefined && cellKey(prior) !== cellKey(value)) {
                return err(chartProblem(block.id, heatmapTrackConflict(track, category, prior, value)));
            }
            held.set(key, value);
        }
        const along = xCategories.map((category) => held.get(cellKey(category)) ?? null);
        const values: Cell[] = [];
        const codeOf = new Map<string, number>();
        for (const value of along) {
            if (value === null || codeOf.has(cellKey(value))) continue;
            codeOf.set(cellKey(value), values.length);
            values.push(value);
        }
        if (values.length === 0 && xCategories.length > 0) {
            return err(chartProblem(block.id, `The track column "${track}" holds no value for any x category.`));
        }
        strips.push({
            title: declaredForColumn(context.labels, track) ?? categoryName(track),
            values,
            codes: along.map((value) => (value === null ? null : (codeOf.get(cellKey(value)) ?? null))),
        });
    }
    return ok(strips);
}

export function heatmapTrackConflict(track: string, category: Cell, prior: Cell, value: Cell): string {
    const text = (cell: Cell): string => shortText(String(cell), 80);
    return `The track column "${text(track)}" holds two values, "${text(prior)}" and "${text(value)}", for the x category "${text(category)}". A track holds one value for each x category.`;
}
