/**
 * The embedding of cells: a UMAP or a t-SNE, one point for each cell.
 *
 * The canonical figure is the scanpy `pl.umap` and the Seurat `DimPlot` of a single-cell study. The two
 * coordinates carry no unit that a reader reads, thus the axes hide, and a small key at the bottom left corner
 * names the two dimensions. One unit on x equals one unit on y, because the embedding places near cells near.
 * The point size follows the cell count by the scanpy rule, and the points draw with a light opacity, thus a
 * dense cluster reads by its shape.
 *
 * A `group` colors the cells by category, and each category name draws on the data at the median place of its
 * cells, as scanpy `legend_loc="on data"` does. No legend draws beside the names. The cells of the groups draw in
 * the mixed order of `drawSliceOf`, thus no group covers the others. A `color` colors the cells on
 * a continuous scale: a zero draws in a light gray ground, the scale clips at the 99th percentile, and the high
 * values draw on top. A `facet` splits the cells into panels of one shared range.
 *
 * The points build through the composition machinery. The names of the categories draw as a small
 * series after the points.
 */

import { err, ok, type Result } from "neverthrow";

import { DRAW_SLICES, drawSliceOf } from "../../contracts/cell-draw-order.js";
import { channelColumn, channelOrder, channelTransform, type ChartBlock, type ChartChannel, type ChartComposition } from "../../contracts/report-blocks.js";
import { declaredForColumn, type ColumnMeaning } from "../../contracts/report-reference.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import type { Cell, ChartRow, EchartOption } from "../chart.js";
import { CHART_INK, CHART_PAGE_TEXT_PX, DIVERGING_RAMP, SEQUENTIAL_RAMP } from "../design.js";
import type { RenderProblem } from "../types.js";
import {
    categoricalPalette,
    categoryName,
    COLOR_BESIDE_GROUP,
    chartProblem,
    colorScale,
    firstAppearance,
    SERIES_ROWS_MEMBER,
    toNumber,
    transformColumn,
    valueAxisTitle,
} from "./common.js";
import { equalRanges, squareLayout } from "./equal-units.js";
import { nameAnchors, type PlotRange } from "./label-room.js";
import type { FigureContext, FigureModule } from "./index.js";

/** The scanpy point area of one cell, in square points, for each cell of the plot: 120000 / n. */
export const SCANPY_AREA_PT2 = 120_000;

/** The bounds of the point diameter of an embedding, in pixels. */
export const EMBEDDING_POINT_MIN_PX = 1;
export const EMBEDDING_POINT_MAX_PX = 6;

/** The opacity of a point of an embedding. An overlap of cells reads darker than a lone cell. */
export const EMBEDDING_OPACITY = 0.6;

/** The ground color of a cell whose continuous value is zero: the light gray of the Seurat `FeaturePlot`. */
export const EMBEDDING_GROUND = "#d3d3d3";

/** The percentile at which the continuous scale of an embedding clips, as scanpy `vmax="p99"` does. */
export const EMBEDDING_CLIP_QUANTILE = 0.99;

/** The share of the longer span that pads each side of an embedding. */
const EMBEDDING_PAD = 0.03;

/**
 * The margins of the squares of an embedding, in pixels: the panel name over each square, and the corner key
 * under and beside the first square.
 */
const EMBEDDING_MARGINS = { top: 22, bottom: 22, left: 22, right: 8 } as const;

/**
 * The smallest width of the band of the color scale at the right of the squares, in pixels. A longer scale
 * title widens the band to its own width, thus the narrowed page body never cuts it.
 */
const EMBEDDING_SCALE_BAND_PX = 96;

/** The width of one character of the scale title, as a share of the page text size, and the pad of the band. */
const SCALE_CHARACTER_SHARE = 0.6;
const SCALE_BAND_PAD_PX = 8;

/** The arrow of the corner key. It points along the axis that its dimension names. */
export const KEY_ARROW = " →";

/** The width of the white outline of a category name on the data, in pixels, as scanpy `legend_fontoutline=2`. */
const NAME_OUTLINE_PX = 2;

/**
 * The cell count from which the points draw on the large path of the runtime. The large path draws a square
 * for each point, thus a smaller embedding draws round points as scanpy does. The large path fills each point
 * with the one color of its series and reads no per-point color of a scale, thus a continuous color never
 * takes it.
 */
export const EMBEDDING_LARGE_CELLS = 50_000;

/**
 * The most layers of a map in mixed order. Each layer takes an entry in each media rule of the page, and a column can hold
 * a value for each cell. The colors repeat long before this count.
 */
export const MAX_MIXED_LAYERS = 2_000;

/** The drawing order of the category names, over each point. */
const NAME_Z = 10;

/** The axis parts that an embedding hides: the line, the ticks, the tick labels, and the grid lines. */
const HIDDEN_AXIS_PARTS: EchartOption = {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { show: false },
    splitLine: { show: false },
};

/** The embedding of cells. */
export const EMBEDDING_FIGURE: FigureModule = {
    reads: new Set(["x", "y", "group", "color", "facet", "label"]),
    derive: deriveEmbedding,
};

/**
 * The point diameter of an embedding of `cells` cells, in pixels: the scanpy area 120000 / n in square points,
 * as a diameter at 96 pixels for each inch, bounded to the embedding range.
 */
export function embeddingPointPx(cells: number): number {
    const areaPt2 = SCANPY_AREA_PT2 / Math.max(1, cells);
    const diameterPx = 2 * Math.sqrt(areaPt2 / Math.PI) * (96 / 72);
    return Math.round(Math.min(EMBEDDING_POINT_MAX_PX, Math.max(EMBEDDING_POINT_MIN_PX, diameterPx)) * 10) / 10;
}

/** The value of one channel in each row: the transformed number where the channel declares a transform. */
function channelValues(rows: readonly ChartRow[], channel: ChartChannel): readonly (Cell | null)[] {
    const column = channelColumn(channel);
    const transform = channelTransform(channel);
    return transform === undefined ? rows.map((row) => row[column] ?? null) : transformColumn(rows, column, transform);
}

/** The axis name of one channel: the column, with its transform where it declares one. */
function channelName(channel: ChartChannel): string {
    const transform = channelTransform(channel);
    return transform === undefined ? channelColumn(channel) : `${transform}(${channelColumn(channel)})`;
}

/** One drawn cell: its pair, its panel, its category, and its continuous value. */
type EmbeddedCell = {
    readonly x: number;
    readonly y: number;
    readonly panel: number;
    readonly group?: string;
    readonly color?: number;
};

function deriveEmbedding(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const encoding = block.encoding ?? {};
    const { x, y, group, color, facet, label } = encoding;
    if (x === undefined || y === undefined) {
        return err(chartProblem(block.id, `The embedding chart needs a column for the "${x === undefined ? "x" : "y"}" channel.`));
    }
    if (group === undefined && color === undefined) {
        return err(chartProblem(block.id, 'The embedding colors its cells by a "group" channel or by a "color" channel. Name one of the two.'));
    }
    if (group !== undefined && color !== undefined) {
        return err(chartProblem(block.id, COLOR_BESIDE_GROUP));
    }
    for (const [member, channel] of [
        ["x", x],
        ["y", y],
    ] as const) {
        if (channelOrder(channel) !== undefined) {
            return err(chartProblem(block.id, `The "${member}" channel of the embedding draws a hidden value axis, thus it takes no "orderBy".`));
        }
    }
    const composition: ChartComposition = {
        series: [
            {
                form: "scatter",
                encoding: {
                    x,
                    y,
                    group,
                    color,
                    label,
                },
            },
        ],
        facet,
    };
    const composed = context.compose(composition, color !== undefined ? { colorOnTop: true } : {});
    if (composed.isErr()) return err(composed.error);

    const xs = channelValues(rows, x);
    const ys = channelValues(rows, y);
    const groups = group === undefined ? undefined : channelValues(rows, group);
    const colors = color === undefined ? undefined : channelValues(rows, color);
    const facets = facet === undefined ? undefined : rows.map((row) => row[channelColumn(facet)] ?? null);
    const panelNames = facets === undefined ? [] : firstAppearance(facets.filter((cell) => cell !== null).map((cell) => `${typeof cell}:${String(cell)}`));
    const panelOf = new Map(panelNames.map((key, place) => [key, place]));

    const cells: EmbeddedCell[] = [];
    for (let index = 0; index < rows.length; index += 1) {
        const px = toNumber(xs[index]);
        const py = toNumber(ys[index]);
        if (px === null || py === null) continue;
        const cellGroup = groups?.[index] ?? null;
        if (groups !== undefined && cellGroup === null) continue;
        const cellColor = colors === undefined ? null : toNumber(colors[index]);
        if (colors !== undefined && cellColor === null) continue;
        const facetCell = facets?.[index] ?? null;
        if (facets !== undefined && facetCell === null) continue;
        cells.push({
            x: px,
            y: py,
            panel: facetCell === null ? 0 : (panelOf.get(`${typeof facetCell}:${String(facetCell)}`) ?? 0),
            group: cellGroup === null ? undefined : categoryName(cellGroup),
            color: cellColor ?? undefined,
        });
    }

    const option = composed.value;
    const panels = Math.max(1, panelNames.length);
    const pointPx = embeddingPointPx(cells.length);
    const layers = (isUnknownArray(option.series) ? option.series : []).map((entry) => {
        const fields = parseUnknownRecord(entry) ?? {};
        const itemStyle = parseUnknownRecord(fields.itemStyle);
        return {
            ...fields,
            large: color === undefined && cells.length >= EMBEDDING_LARGE_CELLS,
            // A path draws a square for each point. A slice of few cells also draws as a path, thus one map holds one shape.
            largeThreshold: 1,
            symbolSize: pointPx,
            itemStyle: itemStyle === undefined ? { opacity: EMBEDDING_OPACITY } : { ...itemStyle, opacity: EMBEDDING_OPACITY },
        };
    });

    const names = group === undefined ? [] : firstAppearance(cells.flatMap((cell) => (cell.group === undefined ? [] : [cell.group])));
    const palette = categoricalPalette(names.length);
    const isMixed = group !== undefined && groups !== undefined && layers.length * DRAW_SLICES <= MAX_MIXED_LAYERS;
    const series = isMixed ? slicedLayers(layers, palette, groups, context.file?.places, context.file?.groups(channelName(group))) : layers;

    const ranges = equalRanges(
        cells.map((cell) => cell.x),
        cells.map((cell) => cell.y),
        { pad: EMBEDDING_PAD, round: false },
    );
    const scaleTitle = color !== undefined ? valueAxisTitle(context.labels, channelName(color)) : "";
    const scaleBand = Math.max(EMBEDDING_SCALE_BAND_PX, Math.ceil(scaleTitle.length * CHART_PAGE_TEXT_PX * SCALE_CHARACTER_SHARE) + SCALE_BAND_PAD_PX);
    const layout = squareLayout({
        panels,
        margins: EMBEDDING_MARGINS,
        side: color !== undefined ? scaleBand : 0,
        visualMaps: color !== undefined ? 1 : 0,
        points: { series: series.length, px: pointPx },
    });

    const xAxes: EchartOption[] = [];
    const yAxes: EchartOption[] = [];
    const keyStyle = { color: CHART_INK, align: "left" };
    for (let panel = 0; panel < panels; panel += 1) {
        const key = panel === 0;
        const keyFields = key
            ? {
                  name: `${valueAxisTitle(context.labels, channelName(x))}${KEY_ARROW}`,
                  nameLocation: "start",
                  nameGap: 0,
                  nameTextStyle: { ...keyStyle, verticalAlign: "top" },
              }
            : undefined;
        xAxes.push({
            type: "value",
            gridIndex: panel,
            ...ranges.x,
            ...HIDDEN_AXIS_PARTS,
            ...keyFields,
        });
        const yKeyFields = key
            ? {
                  name: `${valueAxisTitle(context.labels, channelName(y))}${KEY_ARROW}`,
                  nameLocation: "start",
                  nameRotate: 90,
                  nameGap: 0,
                  nameTextStyle: { ...keyStyle, verticalAlign: "bottom" },
              }
            : undefined;
        yAxes.push({
            type: "value",
            gridIndex: panel,
            ...ranges.y,
            ...HIDDEN_AXIS_PARTS,
            ...yKeyFields,
        });
    }
    // Each panel names its facet value on an axis of no series over its square, thus the name moves with the square.
    for (const [panel, name] of panelNames.entries()) {
        xAxes.push({
            type: "value",
            gridIndex: panel,
            position: "top",
            ...HIDDEN_AXIS_PARTS,
            name: categoryName(name.slice(name.indexOf(":") + 1)),
            nameLocation: "start",
            nameGap: 0,
            nameTextStyle: { color: CHART_INK, align: "left", verticalAlign: "bottom", fontWeight: "bold" },
        });
    }

    const out: EchartOption = {
        tooltip: option.tooltip,
        grid: layout.grid,
        xAxis: xAxes,
        yAxis: yAxes,
        series,
        legend: { show: false },
        media: layout.media,
    };
    if (group !== undefined) {
        return ok({
            ...out,
            color: [...palette],
            series: [...series, ...nameSeries(cells, names, panels, ranges)],
        });
    }
    if (color === undefined) {
        return err(chartProblem(block.id, 'The embedding colors its cells by a "group" channel or by a "color" channel. Name one of the two.'));
    }
    const map = clippedScale(
        cells.flatMap((cell) => (cell.color === undefined ? [] : [cell.color])),
        scaleTitle,
        channelName(color),
        declaredForColumn(context.meanings, channelColumn(color)),
    );
    const composedMaps = isUnknownArray(option.visualMap) ? option.visualMap.map((entry) => parseUnknownRecord(entry) ?? {}) : [];
    const seriesIndex = composedMaps.find((entry) => entry.dimension === 2)?.seriesIndex ?? series.map((_entry, index) => index);
    const place = layout.visualMap?.[0] ?? {};
    return ok({ ...out, visualMap: [{ type: "continuous", seriesIndex, dimension: 2, ...map, ...place }] });
}

/**
 * The layers of the groups, cut into the draw slices of their cells, from the bottom to the top. The groups change their
 * turn in each slice, and each group of the file counts, thus a filter changes no turn. A slice of a group with no cell
 * has no layer. Thus each layer states its color, because the runtime gives the palette in the order of the layers.
 */
function slicedLayers(
    layers: readonly EchartOption[],
    palette: readonly string[],
    groups: readonly (Cell | null)[],
    places: readonly number[] | undefined,
    groupsOfFile: readonly string[] | undefined,
): EchartOption[] {
    // Two groups can have one name in the legend, thus the value of the column tells them apart.
    const inOrder = groupsOfFile ?? groups.flatMap((cell) => (cell === null ? [] : [String(cell)]));
    const turns = new Map(firstAppearance(inOrder).map((name, place) => [name, place]));
    const colors = new Map<unknown, unknown>();
    let next = 0;
    for (const { name, itemStyle } of layers) {
        // A muted group has its own color, and it takes none of the palette.
        if (!colors.has(name)) colors.set(name, parseUnknownRecord(itemStyle)?.color ?? palette[next++ % palette.length]);
    }
    const slices = Array.from({ length: DRAW_SLICES }, (): { readonly turn: number; readonly layer: EchartOption }[] => []);
    for (const layer of layers) {
        const { data, itemStyle, name, [SERIES_ROWS_MEMBER]: rows } = layer;
        if (!isUnknownArray(data) || !(rows instanceof Uint32Array)) throw new Error("a layer of an embedding holds no rows");
        const place = turns.get(String(groups[rows[0] ?? -1]));
        if (place === undefined) throw new Error("the file of an embedding does not hold each of its groups");
        const items = Array.from({ length: DRAW_SLICES }, (): { readonly point: unknown; readonly row: number }[] => []);
        for (const [item, row] of rows.entries()) {
            const inFile = places === undefined ? row : places[row];
            if (inFile === undefined) throw new Error(`the row ${String(row)} of an embedding has no place in the file`);
            items[drawSliceOf(inFile)]?.push({ point: data[item], row });
        }
        for (const [slice, held] of items.entries()) {
            if (held.length === 0) continue;
            slices[slice]?.push({
                turn: (place + slice) % turns.size,
                layer: {
                    ...layer,
                    itemStyle: { ...parseUnknownRecord(itemStyle), color: colors.get(name) },
                    data: held.map(({ point }) => point),
                    [SERIES_ROWS_MEMBER]: Uint32Array.from(held, ({ row }) => row),
                },
            });
        }
    }
    return slices.flatMap((held) => held.sort((a, b) => a.turn - b.turn).map(({ layer }) => layer));
}

/**
 * The continuous scale of an embedding, clipped at the 99th percentile of its values.
 *
 * A column of no negative value takes the sequential ramp from zero to the percentile. A zero lies outside the
 * selected range, thus it draws in the gray ground, and a value past the percentile draws in the top color. A
 * column that crosses zero takes the diverging ramp, symmetric at the percentile of the absolute values, and it
 * draws no ground, because its zero is the middle of the scale.
 */
function clippedScale(values: readonly number[], title: string, column: string, meaning: ColumnMeaning | undefined): EchartOption {
    const sorted = [...values].sort((a, b) => a - b);
    const first = sorted[0];
    const negative = first !== undefined && first < 0;
    if (negative) {
        const reach = quantile(
            values.map((value) => Math.abs(value)).sort((a, b) => a - b),
            EMBEDDING_CLIP_QUANTILE,
        );
        const end = reach > 0 ? reach : 1;
        return withoutRight(colorScale({ min: -end, max: end, ramp: DIVERGING_RAMP }, title, column, meaning));
    }
    const positive = sorted.find((value) => value > 0);
    const clip = quantile(sorted, EMBEDDING_CLIP_QUANTILE);
    const last = sorted[sorted.length - 1];
    const top = clip > 0 ? clip : last !== undefined && last > 0 ? last : 1;
    const low = positive === undefined ? top : Math.min(positive, top);
    return {
        ...withoutRight(colorScale({ min: 0, max: top, ramp: SEQUENTIAL_RAMP }, title, column, meaning)),
        range: [low, top],
        outOfRange: { color: EMBEDDING_GROUND },
    };
}

/** A color scale with no right edge. The layout places the scale by its left edge in the band. */
function withoutRight(map: EchartOption): EchartOption {
    const { right: _right, ...rest } = map;
    return rest;
}

/**
 * The linear quantile of sorted values, as numpy and R type 7 give it. An empty list gives zero.
 */
function quantile(sorted: readonly number[], p: number): number {
    const place = (sorted.length - 1) * p;
    const low = sorted[Math.floor(place)];
    const high = sorted[Math.ceil(place)];
    if (low === undefined || high === undefined) return 0;
    return low + (high - low) * (place - Math.floor(place));
}

/**
 * The series of the category names on the data: one name for each category of each panel, at the median x and
 * the median y of its cells.
 *
 * The median is the computed summary of this figure. It sits inside the cloud of a curved cluster, where a mean
 * can fall between two arms. The names draw in the ink with a white outline, over every point. A name that
 * would cover the name of a larger category moves along y by whole lines inside the square, and a name that
 * finds no free place in the square draws nothing.
 */
function nameSeries(cells: readonly EmbeddedCell[], names: readonly string[], panels: number, plot: PlotRange): EchartOption[] {
    const out: EchartOption[] = [];
    for (let panel = 0; panel < panels; panel += 1) {
        const byName = new Map<string, { xs: number[]; ys: number[] }>();
        for (const cell of cells) {
            if (cell.panel !== panel || cell.group === undefined) continue;
            let entry = byName.get(cell.group);
            if (entry === undefined) {
                entry = { xs: [], ys: [] };
                byName.set(cell.group, entry);
            }
            entry.xs.push(cell.x);
            entry.ys.push(cell.y);
        }
        const present = names.filter((name) => byName.has(name));
        const anchors = nameAnchors(
            present.map((name) => {
                const entry = byName.get(name) ?? { xs: [], ys: [] };
                return { x: median(entry.xs), y: median(entry.ys), text: name };
            }),
            present.map((name) => byName.get(name)?.xs.length ?? 0),
            plot,
        );
        const data = present.flatMap((name, place) => {
            const anchor = anchors[place];
            return anchor === undefined ? [] : [{ value: [anchor.x, anchor.y], name }];
        });
        out.push({
            type: "scatter",
            name: "Category names",
            silent: true,
            symbolSize: 0,
            z: NAME_Z,
            xAxisIndex: panel,
            yAxisIndex: panel,
            tooltip: { show: false },
            label: {
                show: true,
                formatter: "{b}",
                position: "inside",
                color: CHART_INK,
                fontWeight: "bold",
                textBorderColor: "#ffffff",
                textBorderWidth: NAME_OUTLINE_PX,
            },
            data,
        });
    }
    return out;
}

/** The median of some values, read after one sort. */
function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return Number(quantile(sorted, 0.5).toPrecision(12));
}
