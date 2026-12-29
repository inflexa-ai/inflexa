/**
 * The beeswarm: each observation as one point at its value, in the lane of its category, for example the SHAP values of
 * each feature, or the change of each neighborhood of cells in each cell type.
 *
 * The points of a lane that are near each other stack away from the middle of the lane, thus the lane is wide where many
 * points are. The figure computes each place. The jitter of the chart runtime reads a random value, thus the picture of an
 * agent and the plot of an app would differ. The lanes keep the order of the rows, the first category at the top.
 */

import { err, ok, type Result } from "neverthrow";

import { declaredForColumn } from "../../contracts/report-reference.js";
import type { ChartBlock } from "../../contracts/report-blocks.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { CHART_BODY_PX, CHART_PALETTE, MUTED_CHART_COLOR, NO_GROUP_NAME, SCATTER_CROWD_ROWS } from "../design.js";
import type { RenderProblem } from "../types.js";
import {
    categoryAxis,
    categoryAxisTitle,
    categoryName,
    cellName,
    chartProblem,
    COLOR_BESIDE_GROUP,
    colorScale,
    columnPresent,
    continuousScale,
    demandedColumn,
    groupColors,
    guideLine,
    guideMarkLine,
    noNumberFault,
    plainColumn,
    SERIES_GROUP_MEMBER,
    SERIES_ROWS_MEMBER,
    toNumber,
    valueAxis,
    valueAxisTitle,
    withFigureBody,
} from "./common.js";
import { largest, smallest } from "./dense.js";
import type { FigureContext, FigureModule } from "./index.js";
import { classFault } from "./oncoprint.js";

export const BEESWARM_FIGURE: FigureModule = { reads: new Set(["x", "y", "group", "color", "label"]), derive: deriveBeeswarm };

/** The points of one step along the value axis stack in one column. A step is about as wide as a point. */
const STEPS = 120;
/** The part of its lane that the widest column fills, and the largest distance between two points of a column. */
const LANE_SPREAD = 0.86;
const POINT_STEP = 0.16;

const LANE_PX = 30;
const LANES_SHARE = 0.75;
const POINT_PX = 5;
const CROWD_POINT_PX = 3;
const OPACITY = 0.8;

type Point = { readonly row: number; readonly x: number; readonly lane: number; readonly place: number };

/** The place of each point across its lane: 0 is the middle, and the points of one step go to the two sides in turn. */
function swarmOffsets(xs: readonly number[]): number[] {
    const [low, high] = [smallest(xs) ?? 0, largest(xs) ?? 0];
    const counts = new Map<number, number>();
    const turns = xs.map((x) => {
        const step = high > low ? Math.round(((x - low) / (high - low)) * STEPS) : 0;
        const turn = counts.get(step) ?? 0;
        counts.set(step, turn + 1);
        return turn;
    });
    const most = largest([...counts.values()]) ?? 1;
    const distance = Math.min(POINT_STEP, LANE_SPREAD / most);
    return turns.map((turn) => Math.ceil(turn / 2) * (turn % 2 === 0 ? 1 : -1) * distance + 0);
}

function deriveBeeswarm(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const refuse = (detail: string): Result<never, RenderProblem> => err(chartProblem(context.blockId, detail));
    const source = { blockId: context.blockId, rows, columns: context.columns };
    const encoding = block.encoding ?? {};
    const x = demandedColumn("beeswarm", encoding, "x", source);
    if (x.isErr()) return err(x.error);
    const y = demandedColumn("beeswarm", encoding, "y", source);
    if (y.isErr()) return err(y.error);
    const group = plainColumn("beeswarm", encoding, "group", source);
    if (group.isErr()) return err(group.error);
    const color = plainColumn("beeswarm", encoding, "color", source);
    if (color.isErr()) return err(color.error);
    if (group.value !== undefined && color.value !== undefined) return refuse(COLOR_BESIDE_GROUP);
    const { label } = encoding;
    if (label !== undefined && rows.length > 0 && !columnPresent(label, rows, context.columns))
        return refuse(`The column "${label}" is absent from every row.`);

    const lanes = new Map<string, { readonly row: number; readonly x: number }[]>();
    for (const [row, cells] of rows.entries()) {
        const value = toNumber(cells[x.value]);
        const name = cellName(cells[y.value]);
        if (value === null || name === undefined) continue;
        const held = lanes.get(name) ?? [];
        held.push({ row, x: value });
        lanes.set(name, held);
    }
    if (lanes.size === 0) return refuse(`No row holds a number in the "${x.value}" column and a category in the "${y.value}" column.`);
    const names = [...lanes.keys()];
    const points: Point[] = [...lanes.values()].flatMap((held, lane) => {
        const offsets = swarmOffsets(held.map((point) => point.x));
        return held.map((point, at) => ({ ...point, lane, place: Math.round((lane + (offsets[at] ?? 0)) * 1e4) / 1e4 }));
    });

    const symbolSize = points.length > SCATTER_CROWD_ROWS ? CROWD_POINT_PX : POINT_PX;
    const title = valueAxisTitle(context.labels, x.value);
    const cellOf = (point: Point, column: string): string | undefined => cellName(rows[point.row]?.[column]);
    const colorTitle = color.value === undefined ? undefined : (declaredForColumn(context.labels, color.value) ?? color.value);
    const layer = (name: string, own: readonly Point[], paint: string | undefined, valueOf?: (point: Point) => number): EchartOption => ({
        type: "scatter",
        name,
        yAxisIndex: 1,
        symbolSize,
        itemStyle: { color: paint, opacity: OPACITY },
        // The hover names each number of an item, and the place in the lane is no number of the table. The runtime keeps
        // the name of a dimension beside its own methods, thus the text of the table is only the shown name.
        dimensions: [{ name: "value", displayName: title }, { name: "place" }, ...(valueOf === undefined ? [] : [{ name: "color", displayName: colorTitle }])],
        encode: { x: 0, y: 1, tooltip: valueOf === undefined ? [0] : [0, 2] },
        data: own.map((point) => {
            const value = valueOf === undefined ? [point.x, point.place] : [point.x, point.place, valueOf(point)];
            const text = label === undefined ? undefined : cellOf(point, label);
            return text === undefined ? value : { name: text, value };
        }),
        [SERIES_ROWS_MEMBER]: Uint32Array.from(own, ({ row }) => row),
    });

    const extra: EchartOption = { legend: { show: false } };
    const series: EchartOption[] = [];
    if (color.value !== undefined) {
        const column = color.value;
        const numberOf = (point: Point): number | null => toNumber(rows[point.row]?.[column]);
        const colored = points.filter((point) => numberOf(point) !== null);
        if (colored.length === 0) return err(noNumberFault(context.blockId, column));
        const scale = continuousScale(colored.map((point) => numberOf(point) ?? 0));
        const rest = points.filter((point) => numberOf(point) === null);
        if (rest.length > 0) series.push(layer("No value", rest, MUTED_CHART_COLOR));
        series.push(layer(title, colored, undefined, (point) => numberOf(point) ?? 0));
        extra.visualMap = [
            {
                type: "continuous",
                dimension: 2,
                seriesIndex: series.length - 1,
                ...colorScale(scale, colorTitle ?? column, column, declaredForColumn(context.meanings, column)),
            },
        ];
        extra.grid = { right: "18%" };
    } else if (group.value !== undefined) {
        const column = group.value;
        const members = new Map<string | undefined, Point[]>();
        for (const point of [...points].sort((one, other) => one.row - other.row)) {
            const name = cellOf(point, column);
            const own = members.get(name) ?? [];
            own.push(point);
            members.set(name, own);
        }
        const named = [...members.keys()].filter((name) => name !== undefined);
        const tooMany = classFault(context.blockId, column, named);
        if (tooMany !== undefined) return err(tooMany);
        const colorOf = groupColors(named);
        for (const [name, own] of members) {
            series.push({ ...layer(name === undefined ? NO_GROUP_NAME : categoryName(name), own, colorOf(name)), [SERIES_GROUP_MEMBER]: name ?? null });
        }
        extra.legend = { bottom: 0 };
    } else series.push(layer(title, points, CHART_PALETTE[0]));

    const values = points.map((point) => point.x);
    const crossesZero = (smallest(values) ?? 0) < 0 && (largest(values) ?? 0) > 0;
    const [first, ...others] = series;
    const option: EchartOption = {
        tooltip: { trigger: "item" },
        xAxis: valueAxis("x", title, { scale: true }),
        // The first axis names the lanes, and the hidden one gives a point its place inside of a lane.
        yAxis: [
            {
                ...categoryAxis("y", names, { title: categoryAxisTitle(context.labels, y.value), topDown: true }),
                axisTick: { show: false },
                axisLine: { onZero: false },
                splitLine: { show: true },
            },
            { type: "value", min: -0.5, max: names.length - 0.5, inverse: true, show: false },
        ],
        series: [crossesZero ? { ...first, markLine: guideMarkLine([guideLine("x", 0)]) } : first, ...others],
        ...extra,
    };
    const bodyPx = (names.length * LANE_PX) / LANES_SHARE;
    return ok(bodyPx > CHART_BODY_PX ? withFigureBody(option, bodyPx) : option);
}
