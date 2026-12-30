/**
 * The volcano figure, as DESeq2 papers and EnhancedVolcano draw it: the effect on x, the transformed p on y,
 * the null points in gray under the two signal sides, and the names of the most significant signal genes.
 *
 * - The null points draw under the signal points, in gray and smaller. The down side takes the blue of the
 *   palette and the up side takes its vermilion.
 * - The legend names each side with the count of its points.
 * - A `group` or a `color` column gives the colors in place of the sides. A row with no value there draws as a null
 *   point. The guides and the names stay the ones of the sides.
 * - The eight most significant signal points that carry a name show it. The derivation places each name clear of
 *   the other names and of the points, with a leader line to its point. The names place again for the plot and
 *   the text size of each export, and a name that finds no place clear of the earlier names does not print
 *   there.
 * - The effect axis is symmetric around zero, thus the two sides read at one scale.
 * - A row with no p draws no point and counts on no side.
 * - A row whose stored p is 0 draws an upward triangle at the top of the plotted range, on the side of its
 *   effect. It counts on that side, and it takes a name before each finite p.
 *
 * The classification and the guides read one pair of cuts, the declared thresholds or the preset defaults.
 * Thus the color split lands on the drawn lines. The points come from the composition machinery, and the figure draws
 * the rows with a stored p of 0 itself.
 */

import { err, ok, type Result } from "neverthrow";

import { channelColumn, type ChartBlock } from "../../contracts/report-blocks.js";
import { declaredForColumn } from "../../contracts/report-reference.js";
import { readTableCell } from "../../contracts/table-cell.js";
import { expandVolcano, VOLCANO_EFFECT_THRESHOLD, volcanoAxisTitles, type PresetClassification } from "../chart-presets.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { CHANGE_COLORS, inChangeOrder, isChangeColumn } from "../change-column.js";
import type { Cell, ChartRow, EchartOption } from "../chart.js";
import { COLOR_SCALE_BAND_PCT, MUTED_CHART_COLOR } from "../design.js";
import type { RenderProblem } from "../types.js";
import {
    categoricalPalette,
    categoryName,
    chartProblem,
    COLOR_BESIDE_GROUP,
    colorScale,
    continuousScale,
    FIGURE_RANK_MEMBER,
    groupColor,
    noNumberFault,
    plainColumn,
    pValueFault,
    SERIES_GROUP_MEMBER,
    SERIES_ROWS_MEMBER,
    toNumber,
    transformColumn,
    valueAxisTitle,
    withFigureGroups,
    type ChartGroup,
    type PointRank,
} from "./common.js";
import {
    axisOf,
    BELOW_RESOLUTION_SYMBOL,
    BELOW_RESOLUTION_SYMBOL_PX,
    BELOW_RESOLUTION_TOOLTIP,
    belowResolutionHeight,
    belowResolutionRows,
    countText,
    DENSE_NULL_OPACITY,
    DENSE_NULL_SYMBOL_PX,
    DENSE_NULL_Z,
    DENSE_SIGNAL_OPACITY,
    DENSE_SIGNAL_SYMBOL_PX,
    demandedChannel,
    guideBoxes,
    largest,
    niceCeiling,
    plottedValues,
    pointLayer,
    POINT_NAMES,
    pointNameSeries,
    seriesOf,
    sizedSeries,
    symmetricRange,
} from "./dense.js";
import type { FigureContext, FigureMember, FigureModule } from "./index.js";
import { placeLeaderNames, type NamedPoint } from "./label-room.js";

/** The count of signal points that show their name. */
export const VOLCANO_LABEL_COUNT = 8;

/** The sides of a point where a volcano name sits, in the order that the figure tries them. */
export const VOLCANO_NAME_SIDES = ["right", "left", "top"] as const;

/** The color of the down side and of the up side. The null side takes the muted color. */
const SIDE_COLORS = [CHANGE_COLORS.down, CHANGE_COLORS.up] as const;

/** The members of a volcano block that the figure reads. */
const READS: ReadonlySet<FigureMember> = new Set(["x", "y", "label", "group", "color"]);

/** One layer of points. A layer with no color of its own takes the color of each point from the scale. */
type Layer = { readonly name?: string; readonly color?: string; readonly isNull: boolean; readonly group?: string | null };

/** What gives the points their colors. The composition draws one series for each layer, in this order. */
type Paint = {
    readonly layers: readonly Layer[];
    /** The place of the layer of a row, from its plotted pair. */
    readonly layerOf: (x: number | null, y: number | null, index: number) => number | undefined;
    /** The groups that no column of the table holds. */
    readonly groups?: readonly ChartGroup[];
};

/** The three sides of the change, each with the count of its points in its name. */
function sidesPaint(base: PresetClassification, xs: readonly (number | null)[], ys: readonly (number | null)[]): Paint {
    const placeOf = new Map(base.categories.map(({ name }, place) => [name, place]));
    const layerOf: Paint["layerOf"] = (x, y, index) => placeOf.get(base.categoryOf(x, y, index) ?? "");
    const counts = base.categories.map(() => 0);
    for (const [index, x] of xs.entries()) {
        const place = layerOf(x, ys[index] ?? null, index);
        if (place !== undefined) counts[place] = (counts[place] ?? 0) + 1;
    }
    const groups = base.categories.map(({ name }, place) => ({ name, rows: counts[place] ?? 0 }));
    return {
        groups,
        layers: groups.map(({ name, rows }, place) => ({
            name: `${name} (${countText(rows)})`,
            color: SIDE_COLORS[place] ?? MUTED_CHART_COLOR,
            isNull: SIDE_COLORS[place] === undefined,
        })),
        layerOf,
    };
}

/** The most groups of a volcano plot. Each one is a layer, and a column can hold a value for each row. */
const MAX_GROUPS = 500;

/**
 * The values of a column in the plotted rows, in the order of their first row, or in the order of the change. Two values with
 * one name in the legend have one color.
 */
function groupPaint(cells: readonly (Cell | undefined)[], plotted: readonly number[], isChange: boolean): Paint {
    const inRows = [...new Set(plotted.map((index) => cells[index]))];
    const values = isChange ? inChangeOrder(inRows, (cell) => cell) : inRows;
    const names = [...new Set(values.flatMap((cell) => (cell === undefined || groupColor(cell, isChange) !== undefined ? [] : [categoryName(cell)])))];
    const palette = categoricalPalette(names.length);
    const colors = new Map(names.map((name, place) => [name, palette[place % palette.length]]));
    const layers = values.map((cell): Layer => {
        const name = cell === undefined ? undefined : categoryName(cell);
        const color = groupColor(cell, isChange) ?? (name === undefined ? undefined : colors.get(name)) ?? MUTED_CHART_COLOR;
        return { name, color, isNull: color === MUTED_CHART_COLOR, group: cell === undefined ? null : String(cell) };
    });
    const placeOf = new Map(values.map((cell, place) => [cell, place]));
    return { layers, layerOf: (x, y, index) => (x === null || y === null ? undefined : placeOf.get(cells[index])) };
}

/** The cell of each row, and `undefined` for a missing one, as a table of a view reads it. */
function cellsOf(rows: readonly ChartRow[], column: string): (Cell | undefined)[] {
    return rows.map((row) => {
        const cell = Object.hasOwn(row, column) ? row[column] : undefined;
        return typeof cell === "string" && readTableCell(cell).kind === "missing" ? undefined : cell;
    });
}

/** The points on the scale, then the points with no number. */
function scalePaint(numbers: readonly (number | null)[], name: string): Paint {
    return {
        layers: [
            { name, isNull: false },
            { name, isNull: true, color: MUTED_CHART_COLOR },
        ],
        layerOf: (x, y, index) => (x === null || y === null ? undefined : numbers[index] === null ? 1 : 0),
    };
}

/** The split of the composition by the layers. A name in the legend is not the key of a layer, because two values can have one name. */
function splitOf({ layers, layerOf }: Paint): PresetClassification {
    return {
        categories: layers.map(({ isNull }, place) => ({ name: String(place), muted: isNull })),
        categoryOf: (x, y, index) => layerOf(x, y, index)?.toString(),
    };
}

/**
 * The rows whose point can show its name: the signal rows that carry a name, the most significant first. The order reads the plotted p, a stored zero first, and a tie keeps the order of the
 * rows.
 */
function rankedRows(
    rows: readonly ChartRow[],
    labelColumn: string | undefined,
    base: PresetClassification,
    xs: readonly (number | null)[],
    ys: readonly (number | null)[],
    zeros: ReadonlySet<number>,
): number[] {
    if (labelColumn === undefined) return [];
    const signal = new Set(base.categories.filter((category) => !category.muted).map((category) => category.name));
    const candidates: number[] = [];
    for (let index = 0; index < rows.length; index += 1) {
        const category = base.categoryOf(xs[index] ?? null, ys[index] ?? null, index);
        const name = rows[index]?.[labelColumn];
        if (category !== undefined && signal.has(category) && name !== undefined && String(name).trim() !== "") candidates.push(index);
    }
    const rank = (index: number): number => (zeros.has(index) ? Number.POSITIVE_INFINITY : (ys[index] ?? 0));
    candidates.sort((a, b) => (rank(a) === rank(b) ? a - b : rank(b) - rank(a)));
    return candidates;
}

function deriveVolcano(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const encoding = block.encoding ?? {};
    const x = demandedChannel(context.blockId, "volcano", encoding, "x");
    if (x.isErr()) return err(x.error);
    const y = demandedChannel(context.blockId, "volcano", encoding, "y");
    if (y.isErr()) return err(y.error);
    const expansion = expandVolcano(x.value, y.value, encoding, block.thresholds);
    const base = expansion.classification;
    const xs = plottedValues(rows, x.value);
    const pColumn = channelColumn(y.value);
    const fault = pValueFault(context.blockId, rows, pColumn);
    if (fault !== undefined) return err(fault);
    const finite = transformColumn(rows, pColumn, "neg_log10");
    const peak = largest(finite.flatMap((value, index) => (value !== null && xs[index] !== null ? [value] : []))) ?? 0;
    const zeroRows = belowResolutionRows(rows, pColumn, xs);
    const zeros = new Set(zeroRows);
    const zeroY = belowResolutionHeight(peak, expansion.cut);
    // A stored zero draws at the top of the plotted range, thus the counts and the names read it there. The
    // composition reads the transformed column, which drops it, and the figure draws it in a series of its own.
    const ys = finite.map((value, index) => (zeros.has(index) ? zeroY : value));
    const source = { blockId: context.blockId, rows, columns: context.columns };
    const group = plainColumn("volcano", encoding, "group", source);
    if (group.isErr()) return err(group.error);
    const color = plainColumn("volcano", encoding, "color", source);
    if (color.isErr()) return err(color.error);
    if (group.value !== undefined && color.value !== undefined) return err(chartProblem(context.blockId, COLOR_BESIDE_GROUP));
    const plotted = [...xs.keys()].filter((index) => xs[index] !== null && ys[index] !== null);
    const colorColumn = color.value;
    const numbers = colorColumn === undefined ? undefined : cellsOf(rows, colorColumn).map(toNumber);
    if (colorColumn !== undefined && plotted.length > 0 && plotted.every((index) => numbers?.[index] === null))
        return err(noNumberFault(context.blockId, colorColumn));
    const titles = volcanoAxisTitles(x.value);
    let paint = sidesPaint(base, xs, ys);
    if (numbers !== undefined) paint = scalePaint(numbers, valueAxisTitle(context.labels, pColumn, titles.y));
    if (group.value !== undefined) {
        const cells = cellsOf(rows, group.value);
        paint = groupPaint(cells, plotted, isChangeColumn(context.file?.groups(group.value) ?? cells));
        const count = paint.layers.length;
        if (count > MAX_GROUPS) {
            const detail = `The group column "${group.value}" has ${String(count)} groups, and a volcano plot takes ${String(MAX_GROUPS)} at most.`;
            return err(chartProblem(context.blockId, detail));
        }
    }
    const composed = context.compose(expansion.composition, { preset: titles, classification: splitOf(paint) });
    if (composed.isErr()) return err(composed.error);

    const reach = largest(xs.flatMap((value, index) => (value !== null && ys[index] !== null ? [Math.abs(value)] : [])));
    const effect = block.thresholds?.effect ?? VOLCANO_EFFECT_THRESHOLD;
    const end = niceCeiling(Math.max(reach ?? 0, effect));
    const option = composed.value;
    const labelColumn = encoding.label;
    const ranked = rankedRows(rows, labelColumn, base, xs, ys, zeros);
    const names: NamedPoint[] = ranked
        .slice(0, VOLCANO_LABEL_COUNT)
        .map((index) => ({ x: xs[index] ?? 0, y: ys[index] ?? 0, text: String(rows[index]?.[labelColumn ?? ""]) }));
    const top = zeroRows.length > 0 ? Math.max(peak, zeroY) : peak;
    // The figure states the end of the p axis, thus a name can use the room over the highest point.
    const plot = { x: { min: -end, max: end }, y: { min: 0, max: niceCeiling(top) } };
    const text = sizedSeries([POINT_NAMES], (frame) =>
        pointNameSeries(
            names,
            placeLeaderNames(
                names,
                { xs, ys, pointPx: DENSE_SIGNAL_SYMBOL_PX },
                plot,
                VOLCANO_NAME_SIDES,
                plot.y.max,
                frame,
                guideBoxes(seriesOf(option), plot, frame),
            ),
        ),
    );
    const nameOf = labelColumn === undefined ? undefined : (index: number) => rows[index]?.[labelColumn];
    const itemOf = (index: number): unknown => {
        const number = numbers?.[index] ?? null;
        const value = [xs[index] ?? 0, ys[index] ?? 0, ...(number === null ? [] : [number])];
        const name = nameOf?.(index);
        return name === undefined ? value : { name: String(name), value };
    };
    const composedSeries = seriesOf(option);
    const composedLayers = paint.layers.map((layer, place): EchartOption => ({
        ...composedSeries[place],
        ...layerFields(layer, DENSE_SIGNAL_SYMBOL_PX, DENSE_NULL_SYMBOL_PX),
    }));
    const composedAux = composedSeries.slice(paint.layers.length);
    if (numbers !== undefined) {
        // The large path of the runtime draws one fill, and a scale gives each point its own.
        const scaled = rowsByLayer(paint, xs, finite)[0] ?? [];
        composedLayers[0] = { ...composedLayers[0], large: false, data: scaled.map(itemOf) };
    }
    const zeroMembers = rowsByLayer(paint, xs, ys, zeroRows);
    const zeroLayers = paint.layers.flatMap((layer, place): EchartOption[] => {
        const members = zeroMembers[place] ?? [];
        if (members.length === 0) return [];
        return [
            {
                type: "scatter",
                symbol: BELOW_RESOLUTION_SYMBOL,
                ...layerFields(layer, BELOW_RESOLUTION_SYMBOL_PX, BELOW_RESOLUTION_SYMBOL_PX),
                tooltip: BELOW_RESOLUTION_TOOLTIP,
                data: members.map(itemOf),
                [SERIES_ROWS_MEMBER]: Uint32Array.from(members),
            },
        ];
    });
    const composedNames = [...new Set(paint.layers.flatMap(({ name }) => name ?? []))];
    const drawn: EchartOption = {
        ...option,
        ...text.member,
        // The legend names the layers alone, and never the series of the point names.
        legend: numbers === undefined ? { ...parseUnknownRecord(option.legend), data: composedNames } : { show: false },
        xAxis: { ...axisOf(option, "xAxis"), ...symmetricRange(end) },
        yAxis: { ...axisOf(option, "yAxis"), min: plot.y.min, max: plot.y.max },
        series: [...composedLayers, ...zeroLayers, ...composedAux, ...text.page],
    };
    if (numbers !== undefined && colorColumn !== undefined) {
        const scale = continuousScale(plotted.flatMap((index) => numbers[index] ?? []));
        const map = colorScale(scale, valueAxisTitle(context.labels, colorColumn), colorColumn, declaredForColumn(context.meanings, colorColumn));
        const seriesIndex = zeroMembers[0]?.length ? [0, composedLayers.length] : [0];
        drawn.grid = { right: `${String(COLOR_SCALE_BAND_PCT)}%` };
        drawn.visualMap = [{ type: "continuous", seriesIndex, dimension: 2, ...map }];
    }
    const withGroups = paint.groups === undefined ? drawn : withFigureGroups(drawn, paint.groups);
    const rank: PointRank = { rows: Uint32Array.from(ranked), count: VOLCANO_LABEL_COUNT };
    return ok({ ...withGroups, [FIGURE_RANK_MEMBER]: labelColumn === undefined ? undefined : rank });
}

/** The rows of `among` with a plotted pair, for each layer. */
function rowsByLayer(paint: Paint, xs: readonly (number | null)[], ys: readonly (number | null)[], among: Iterable<number> = xs.keys()): number[][] {
    const members: number[][] = paint.layers.map(() => []);
    for (const index of among) {
        const place = paint.layerOf(xs[index] ?? null, ys[index] ?? null, index);
        if (place !== undefined) members[place]?.push(index);
    }
    return members;
}

function layerFields({ name, color, isNull, group }: Layer, signalPx: number, nullPx: number): EchartOption {
    const look = isNull ? pointLayer(color, nullPx, DENSE_NULL_OPACITY, DENSE_NULL_Z) : pointLayer(color, signalPx, DENSE_SIGNAL_OPACITY);
    return { name, ...look, [SERIES_GROUP_MEMBER]: group };
}

/** The volcano figure module. */
export const VOLCANO_FIGURE: FigureModule = { reads: READS, derive: deriveVolcano };
