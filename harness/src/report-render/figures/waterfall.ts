/**
 * The waterfall plot of a trial: the best change of the tumor size of each patient, from the largest increase to the
 * largest decrease.
 *
 * The two guide lines are the limits of RECIST 1.1: an increase of 20 percent is a progression, and a decrease of 30
 * percent is a partial response. A change in fractions keeps both lines outside of the plot, and then none draws.
 */

import { err, ok, type Result } from "neverthrow";

import { declaredForColumn } from "../../contracts/report-reference.js";
import type { ChartBlock } from "../../contracts/report-blocks.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { CHART_PALETTE, NO_GROUP_NAME } from "../design.js";
import type { RenderProblem } from "../types.js";
import {
    categoryAxis,
    categoryAxisTitle,
    categoryName,
    cellName,
    chartProblem,
    demandedColumn,
    groupColors,
    guideLine,
    guideMarkLine,
    plainColumn,
    roundExtent,
    SERIES_GROUP_MEMBER,
    SERIES_ROWS_MEMBER,
    toNumber,
    valueAxis,
    valueAxisTitle,
} from "./common.js";
import type { FigureContext, FigureModule } from "./index.js";
import { classFault } from "./oncoprint.js";

export const WATERFALL_FIGURE: FigureModule = { reads: new Set(["x", "y", "group"]), derive: deriveWaterfall };

/** The names of more patients than this are not readable under the bars. */
const NAMES_MAX = 60;

/** The label of each line is at the side where the bars go the other way. */
const DECREASE = guideLine("y", -30, "−30%");
const GUIDES = [guideLine("y", 20, "+20%"), { ...DECREASE, label: { ...parseUnknownRecord(DECREASE.label), position: "insideStartBottom" } }];

type Bar = { readonly name: string; readonly change: number; readonly row: number; readonly group: string | undefined };

function deriveWaterfall(block: ChartBlock, rows: readonly ChartRow[], context: FigureContext): Result<EchartOption, RenderProblem> {
    const source = { blockId: context.blockId, rows, columns: context.columns };
    const encoding = block.encoding ?? {};
    const x = demandedColumn("waterfall", encoding, "x", source);
    if (x.isErr()) return err(x.error);
    const y = demandedColumn("waterfall", encoding, "y", source);
    if (y.isErr()) return err(y.error);
    const group = plainColumn("waterfall", encoding, "group", source);
    if (group.isErr()) return err(group.error);

    const bars: Bar[] = [];
    const seen = new Set<string>();
    for (const [index, row] of rows.entries()) {
        const change = toNumber(row[y.value]);
        const name = cellName(row[x.value]);
        if (name !== undefined && seen.has(name)) {
            return err(
                chartProblem(context.blockId, `The patient "${name}" has two rows. A waterfall plot draws the best change of each patient, thus give one row.`),
            );
        }
        if (name !== undefined) seen.add(name);
        if (change === null) continue;
        if (name === undefined) return err(chartProblem(context.blockId, `The row ${String(index + 1)} names no patient in the "${x.value}" column.`));
        bars.push({ name, change, row: index, group: group.value === undefined ? undefined : cellName(row[group.value]) });
    }
    if (bars.length === 0) return err(chartProblem(context.blockId, `The column "${y.value}" holds no number.`));
    bars.sort((a, b) => b.change - a.change || a.row - b.row);

    const members = new Map<string | undefined, { readonly bar: Bar; readonly place: number }[]>();
    // The groups keep the order of the rows, thus the sort of the bars moves no color.
    for (const { group: name } of [...bars].sort((one, other) => one.row - other.row)) if (!members.has(name)) members.set(name, []);
    for (const [place, bar] of bars.entries()) members.get(bar.group)?.push({ bar, place });
    const groups = [...members.keys()];
    const tooMany =
        group.value === undefined
            ? undefined
            : classFault(
                  context.blockId,
                  group.value,
                  groups.filter((name) => name !== undefined),
              );
    if (tooMany !== undefined) return err(tooMany);
    const colorOf = groupColors(groups);
    const title = valueAxisTitle(context.labels, y.value, "Best change from baseline (%)");
    // The range holds each bar, thus a line keeps its place when a person hides a group.
    const [min, max] = roundExtent(Math.min(0, bars.at(-1)?.change ?? 0), Math.max(0, bars[0]?.change ?? 0));
    const series = [...members].map(([name, own], at): EchartOption => {
        return {
            type: "bar",
            name: group.value === undefined ? title : name === undefined ? NO_GROUP_NAME : categoryName(name),
            // Each patient has one bar, thus the bars of the groups share one lane.
            barGap: "-100%",
            barCategoryGap: "15%",
            itemStyle: { color: group.value === undefined ? CHART_PALETTE[0] : colorOf(name) },
            markLine: at === 0 ? guideMarkLine(GUIDES) : undefined,
            data: own.map(({ bar, place }) => [place, bar.change]),
            [SERIES_ROWS_MEMBER]: own.map(({ bar }) => Uint32Array.of(bar.row)),
            [SERIES_GROUP_MEMBER]: group.value === undefined ? undefined : (name ?? null),
        };
    });
    const hasNames = bars.length <= NAMES_MAX;
    const xAxis: EchartOption = {
        ...categoryAxis(
            "x",
            bars.map((bar) => bar.name),
            { title: hasNames ? categoryAxisTitle(context.labels, x.value) : (declaredForColumn(context.labels, x.value) ?? "Patients") },
        ),
        // The names stay under the plot, and not at the line of 0, where the bars would cover them.
        axisLine: { onZero: false },
        axisTick: { show: false },
        axisLabel: hasNames ? undefined : { show: false },
    };
    return ok({
        tooltip: { trigger: "item" },
        grid: { containLabel: true },
        xAxis,
        yAxis: valueAxis("y", title, { min, max }),
        series,
        legend: group.value === undefined ? { show: false } : { bottom: 0 },
    });
}
