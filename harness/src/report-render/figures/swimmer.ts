/**
 * The swimmer plot of a trial: one lane for each patient, with the periods of the treatment as bars and the events as
 * symbols over them.
 *
 * A row with a `low` and a `high` is a period, and a row with an empty `high` is an event at `low`. A patient who goes on
 * after the end of a period has a `censor` over 0 there, and the bar ends in an arrow. The lanes keep the order of the
 * rows, the first patient at the top.
 */

import { err, ok, type Result } from "neverthrow";

import { declaredForColumn } from "../../contracts/report-reference.js";
import type { ChartBlock } from "../../contracts/report-blocks.js";
import { PERIOD_RENDERER } from "../chart-renderers.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { CHART_BODY_PX, CHART_GROUND, CHART_PALETTE, NO_GROUP_NAME } from "../design.js";
import type { RenderProblem } from "../types.js";
import {
    AREA_LEGEND_ICON,
    categoryAxis,
    categoryAxisTitle,
    categoryName,
    cellName,
    chartProblem,
    demandedColumn,
    groupColors,
    plainColumn,
    SERIES_GROUP_MEMBER,
    SERIES_ROWS_MEMBER,
    toNumber,
    valueAxis,
    valueAxisTitle,
    withFigureBody,
} from "./common.js";
import type { FigureContext, FigureModule } from "./index.js";
import { classFault } from "./oncoprint.js";

export const SWIMMER_FIGURE: FigureModule = { reads: new Set(["y", "low", "high", "group", "censor"]), derive: deriveSwimmer };

const LANE_PX = 18;
/** The part of the body that the lanes take. The axis and the legend take the rest. */
const LANES_SHARE = 0.75;

const EVENT_PX = 9;
/** The symbols of the events. Each kind has a color and a symbol, because a small mark on a bar shows its color badly. */
const EVENT_SYMBOLS = ["triangle", "diamond", "circle", "rect", "pin", "arrow"] as const;

type Item = { readonly row: number; readonly lane: number; readonly start: number; readonly end: number | undefined; readonly goesOn: boolean };

function deriveSwimmer(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const refuse = (detail: string): Result<never, RenderProblem> => err(chartProblem(context.blockId, detail));
    const source = { blockId: context.blockId, rows, columns: context.columns };
    const encoding = block.encoding ?? {};
    const y = demandedColumn("swimmer", encoding, "y", source);
    if (y.isErr()) return err(y.error);
    const low = demandedColumn("swimmer", encoding, "low", source);
    if (low.isErr()) return err(low.error);
    const high = demandedColumn("swimmer", encoding, "high", source);
    if (high.isErr()) return err(high.error);
    const group = plainColumn("swimmer", encoding, "group", source);
    if (group.isErr()) return err(group.error);
    const censor = plainColumn("swimmer", encoding, "censor", source);
    if (censor.isErr()) return err(censor.error);

    const lanes = new Map<string, number>();
    const items = new Map<string | undefined, Item[]>();
    for (const [row, cells] of rows.entries()) {
        const name = cellName(cells[y.value]);
        if (name === undefined) return refuse(`The row ${String(row + 1)} names no patient in the "${y.value}" column.`);
        const start = toNumber(cells[low.value]);
        if (start === null) return refuse(`A row of the patient "${name}" holds no number in the "${low.value}" column.`);
        const end = cellName(cells[high.value]) === undefined ? undefined : toNumber(cells[high.value]);
        if (end === null || (end !== undefined && end < start)) {
            return refuse(`A period of the patient "${name}" starts at ${String(start)}, and its end "${String(cells[high.value])}" is no later number.`);
        }
        const lane = lanes.get(name) ?? lanes.size;
        lanes.set(name, lane);
        const kind = group.value === undefined ? undefined : cellName(cells[group.value]);
        const goesOn = censor.value !== undefined && (toNumber(cells[censor.value]) ?? 0) > 0;
        const held = items.get(kind) ?? [];
        held.push({ row, lane, start, end, goesOn });
        items.set(kind, held);
    }
    if (lanes.size === 0) return refuse("The swimmer plot has no rows. It needs one row for each period and for each event.");

    const kinds = [...items.keys()].filter((kind) => kind !== undefined);
    const tooMany = group.value === undefined ? undefined : classFault(context.blockId, group.value, kinds);
    if (tooMany !== undefined) return err(tooMany);
    const eventKinds = kinds.filter((kind) => items.get(kind)?.some((item) => item.end === undefined));
    const groupColor = groupColors(kinds);
    const colorOf = (kind: string | undefined): string => (group.value === undefined ? CHART_PALETTE[0] : groupColor(kind));
    const title = valueAxisTitle(context.labels, high.value, "Time");
    const periods: EchartOption[] = [];
    const events: EchartOption[] = [];
    for (const [kind, held] of items) {
        const shared = {
            name: group.value === undefined ? title : kind === undefined ? NO_GROUP_NAME : categoryName(kind),
            [SERIES_GROUP_MEMBER]: group.value === undefined ? undefined : (kind ?? null),
        };
        const bars = held.filter((item) => item.end !== undefined);
        if (bars.length > 0) {
            periods.push({
                ...shared,
                type: "custom",
                renderItem: PERIOD_RENDERER,
                dimensions: ["Start", "End", "lane", "goes on"],
                encode: { x: [0, 1], y: 2, tooltip: [0, 1] },
                itemStyle: { color: colorOf(kind) },
                data: bars.map(({ start, end, lane, goesOn }) => [start, end, lane, goesOn ? 1 : 0]),
                [SERIES_ROWS_MEMBER]: Uint32Array.from(bars, ({ row }) => row),
            });
        }
        const marks = held.filter((item) => item.end === undefined);
        if (marks.length > 0) {
            events.push({
                ...shared,
                type: "scatter",
                symbol: EVENT_SYMBOLS[Math.max(0, kind === undefined ? 0 : eventKinds.indexOf(kind)) % EVENT_SYMBOLS.length],
                symbolSize: EVENT_PX,
                z: 5,
                // A white edge keeps an event apart from a bar of a near color.
                itemStyle: { color: colorOf(kind), borderColor: CHART_GROUND, borderWidth: 1, opacity: 1 },
                data: marks.map(({ start, lane }) => [start, lane]),
                [SERIES_ROWS_MEMBER]: Uint32Array.from(marks, ({ row }) => row),
            });
        }
    }
    const legend = [
        ...periods.map(({ name }) => ({ name, icon: AREA_LEGEND_ICON })),
        ...events.filter(({ name }) => !periods.some((entry) => entry.name === name)).map(({ name, symbol }) => ({ name, icon: symbol })),
    ];
    const option: EchartOption = {
        tooltip: { trigger: "item" },
        grid: { containLabel: true },
        xAxis: valueAxis("x", declaredForColumn(context.labels, high.value) ?? title),
        yAxis: { ...categoryAxis("y", [...lanes.keys()], { title: categoryAxisTitle(context.labels, y.value), topDown: true }), axisTick: { show: false } },
        series: [...periods, ...events],
        legend: group.value === undefined ? { show: false } : { bottom: 0, data: legend },
    };
    const bodyPx = (lanes.size * LANE_PX) / LANES_SHARE;
    return ok(bodyPx > CHART_BODY_PX ? withFigureBody(option, bodyPx) : option);
}
