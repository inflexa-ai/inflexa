/**
 * The settings of a view on its derived chart: the limits and the scale of the axes, the hidden groups, the look, and the
 * names beside the points. The settings mean the same for each chart of points, thus they change the option and not the
 * figure modules.
 *
 * Browser-safe.
 */

import { err, ok, type Result } from "neverthrow";

import { ViewSchema, type ViewChartType } from "../contracts/view.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { roundExtent, type DerivedChart, type EchartOption } from "./chart.js";
import { SIZED_SERIES_MEMBER } from "./chart-renderers.js";
import { CHART_PAGE_TEXT_PX, SIZE_CHANNEL_RANGE_PX } from "./design.js";
import { categoryName, itemPlace } from "./figures/common.js";
import { countText, guideBoxes, POINT_NAMES, pointNameSeries, seriesOf, sizedSeries } from "./figures/dense.js";
import { placeLeaderNames, type NamedPoint, type NameFrame, type PlotRange } from "./figures/label-room.js";
import { VOLCANO_NAME_SIDES } from "./figures/volcano.js";
import { LEFT_OUT, shortText, type ViewFacts } from "./view-facts.js";
import { cellOf, chartScale, checkedRows, type ChartView, type ViewTable } from "./view-rows.js";

/** The charts of points on one pair of axes. Another chart draws none of the settings. */
const POINT_CHARTS: ReadonlySet<ViewChartType> = new Set(["volcano", "ma", "scatter"]);

/** The text sizes of a view, in pixels. */
export const VIEW_TEXT_PX = { small: 10, medium: CHART_PAGE_TEXT_PX, large: 15 } as const;

/** The size of a chart in pixels, with the labels of its axes. */
export type ChartSize = { readonly widthPx: number; readonly heightPx: number };

/** The room of a chart of the page outside of its plot. A chart with fewer parts around the plot has a larger plot, and its names stay clear. */
const AROUND_PLOT = { widthPx: 140, heightPx: 115 };

export type LookedChart = Pick<DerivedChart, "option" | "seriesRows"> & {
    readonly seriesGroups: readonly (string | null | undefined)[];
    /** The names beside the points, for a chart whose names the settings place. */
    readonly names?: readonly string[];
    readonly leftOut: ViewFacts["leftOut"];
};

type LookInput = { readonly view: ChartView; readonly table: ViewTable; readonly shown: readonly number[]; readonly size: ChartSize | undefined };

/** A view that sets nothing, thus each member holds its default. */
const PLAIN = ViewSchema.parse({ kind: "table", source: { path: "-" } });

function setMembers(view: ChartView): ReadonlySet<string> {
    const plain: Record<string, unknown> = { ...PLAIN };
    return new Set(LEFT_OUT.filter((member) => JSON.stringify(view[member]) !== JSON.stringify(plain[member])));
}

/**
 * The group of each series as the facts name it: null for the rows with no group, and `undefined` for a series that is no
 * group. The name of a series is for a legend, thus it can hold the count of the group, and a space for an underscore.
 */
function groupsOfSeries({ option, seriesRows, groups = [] }: DerivedChart, { view, table, shown }: LookInput): LookedChart["seriesGroups"] {
    const column = "group" in view.chart && view.chart.group !== undefined ? table.columns.get(view.chart.group) : undefined;
    return seriesOf(option).map(({ name }, index) => {
        const rows = seriesRows[index];
        if (rows === undefined) return undefined;
        const ofFigure = groups.find((group) => name === group.name || name === `${group.name} (${countText(group.rows)})`);
        if (ofFigure !== undefined) return ofFigure.name;
        if (column === undefined || rows[0] === undefined) return undefined;
        const value = cellOf(column, shown[rows[0]] ?? -1);
        if (value === undefined) return null;
        return name === categoryName(value) ? String(value) : undefined;
    });
}

/** Draw the settings of a view on its chart. The error is a sentence for the reader of a refusal. */
export function drawSettings(derived: DerivedChart, input: LookInput): Result<LookedChart, string> {
    const { view, table } = input;
    const seriesGroups = groupsOfSeries(derived, input);
    const set = setMembers(view);
    const leftOut = new Set(set);
    const listed = (): ViewFacts["leftOut"] => LEFT_OUT.filter((member) => leftOut.has(member));
    if (!POINT_CHARTS.has(view.chart.type)) return ok({ option: derived.option, seriesRows: derived.seriesRows, seriesGroups, leftOut: listed() });

    const chosen = checkedRows(view.labels.points, view, table);
    if (chosen.isErr()) return err(chosen.error);

    const scaled = set.has("axes") ? withAxes(derived, view) : undefined;
    if (scaled?.isErr() === true) return err(scaled.error);
    const onAxes = scaled?._unsafeUnwrap();
    if (onAxes !== undefined) leftOut.delete("axes");

    const hidden = withoutGroups({ option: onAxes ?? derived.option, seriesRows: derived.seriesRows, seriesGroups }, view.look.hiddenGroups);
    const option = withStyle(hidden.option, view);
    if (view.look.pointSize === null || !hasSizes(view)) leftOut.delete("look");

    const isRanked = derived.ranked !== undefined;
    const named = withNames({ ...derived, option, seriesRows: hidden.seriesRows }, input);
    if (named !== undefined && (isRanked || (view.labels.top ?? 0) === 0)) leftOut.delete("labels");
    return ok({ ...(named ?? { option, names: [] }), seriesRows: hidden.seriesRows, seriesGroups, leftOut: listed() });
}

const hasSizes = ({ chart }: ChartView): boolean => "size" in chart && chart.size !== undefined;

// ── The axes ────────────────────────────────────────────────────────────────

const AXES = ["x", "y"] as const;
type AxisName = (typeof AXES)[number];
const optionKey = (axis: AxisName): "xAxis" | "yAxis" => (axis === "x" ? "xAxis" : "yAxis");
const axisIn = (option: EchartOption, axis: AxisName): EchartOption => parseUnknownRecord(option[optionKey(axis)]) ?? {};
const isNumeric = ({ type }: EchartOption): boolean => type === "value" || type === "log";

/** The option with the limits and the scale of the view, or `undefined` when an axis with a setting shows no numbers. */
function withAxes({ option, seriesRows }: DerivedChart, { axes, chart }: ChartView): Result<EchartOption | undefined, string> {
    const drawn = { ...option };
    const inLimits: ((value: number) => boolean)[] = [];
    for (const axis of AXES) {
        const fields = axisIn(option, axis);
        const { min, max } = axes[axis];
        // An axis of `-log10` shows a logarithm already.
        const log = axes[axis].log && chartScale(chart, axis) !== "neg_log10";
        if (min === null && max === null && !log) {
            const isLog = fields.type === "log";
            inLimits.push((value) => !isLog || value > 0);
            continue;
        }
        if (!isNumeric(fields)) return ok(undefined);
        const type = log ? "log" : fields.type;
        const limit = (value: unknown): number | undefined => (typeof value !== "number" || (type === "log" && value <= 0) ? undefined : value);
        const [low, high] = [limit(min), limit(max)];
        // The interval of a figure divides the range of the figure.
        const { interval, ...rest } = fields;
        const kept = low === undefined && high === undefined && !log ? { interval } : {};
        drawn[optionKey(axis)] = { ...rest, ...kept, type, min: low ?? limit(fields.min), max: high ?? limit(fields.max) };
        inLimits.push((value) => (type !== "log" || value > 0) && value >= (low ?? Number.NEGATIVE_INFINITY) && value <= (high ?? Number.POSITIVE_INFINITY));
    }
    drawn.series = seriesOf(option).map((entry) => (entry.markLine === undefined ? entry : { ...entry, markLine: guidesOnAxes(entry.markLine, drawn) }));
    const isDrawn = (item: unknown): boolean => {
        const place = itemPlace(item);
        return place !== undefined && inLimits.every((has, index) => has(place[index] ?? Number.NaN));
    };
    const series = seriesOf(option).filter((_entry, index) => seriesRows[index] !== undefined);
    if (series.some(({ data }) => isUnknownArray(data) && data.some(isDrawn))) return ok(drawn);
    return err(`no point is inside the limits of the axes (${AXES.map((axis) => limitsText(axis, axes[axis])).join(", ")}); nothing was drawn`);
}

/** The guide lines that have a place on the axes. A log axis has none for a line at 0 or less. */
function guidesOnAxes(markLine: unknown, option: EchartOption): unknown {
    const fields = parseUnknownRecord(markLine);
    if (!isUnknownArray(fields?.data)) return markLine;
    const lost = AXES.map(optionKey).filter((key) => parseUnknownRecord(option[key])?.type === "log");
    const data = fields.data.filter((entry) => {
        const line = parseUnknownRecord(entry);
        return !lost.some((key) => typeof line?.[key] === "number" && line[key] <= 0);
    });
    return { ...fields, data };
}

function limitsText(axis: AxisName, { min, max, log }: ChartView["axes"][AxisName]): string {
    return `${axis} from ${min === null ? "the data" : String(min)} to ${max === null ? "the data" : String(max)}${log ? " on a log axis" : ""}`;
}

// ── The groups and the look ─────────────────────────────────────────────────

/** The chart with no points in each hidden group. Its series stay, thus the other groups keep their colors and the guide lines stay. */
function withoutGroups(
    { option, seriesRows, seriesGroups }: Omit<LookedChart, "leftOut">,
    hiddenGroups: readonly (string | null)[],
): Pick<DerivedChart, "option" | "seriesRows"> {
    const hidden = new Set(hiddenGroups);
    // An app knows a long name only as the facts cut it.
    const isHidden = seriesGroups.map((group) => group !== undefined && (hidden.has(group) || (group !== null && hidden.has(shortText(group)))));
    if (!isHidden.includes(true)) return { option, seriesRows };
    const series = seriesOf(option);
    const shownNames = new Set(series.filter((_entry, index) => isHidden[index] !== true).map(({ name }) => name));
    const legend = parseUnknownRecord(option.legend);
    const emptied: EchartOption = { ...option, series: series.map((entry, index) => (isHidden[index] === true ? { ...entry, data: [] } : entry)) };
    if (isUnknownArray(legend?.data))
        emptied.legend = { ...legend, data: legend.data.filter((entry) => shownNames.has(parseUnknownRecord(entry)?.name ?? entry)) };
    return { option: emptied, seriesRows: seriesRows.map((rows, index) => (isHidden[index] === true ? new Uint32Array() : rows)) };
}

function withStyle(option: EchartOption, view: ChartView): EchartOption {
    const { opacity, pointSize, textSize, hideGrid, hideGuides } = view.look;
    const text = textSize === null ? undefined : { fontSize: VIEW_TEXT_PX[textSize] };
    const axis = (input: EchartOption): EchartOption => {
        const fields = { ...input };
        if (text !== undefined) {
            fields.axisLabel = { ...parseUnknownRecord(fields.axisLabel), ...text };
            fields.nameTextStyle = { ...parseUnknownRecord(fields.nameTextStyle), ...text };
        }
        if (hideGrid) fields.splitLine = { show: false };
        return fields;
    };
    const styled: EchartOption = { ...option, xAxis: axis(axisIn(option, "x")), yAxis: axis(axisIn(option, "y")) };
    styled.series = seriesOf(option).map((entry) => {
        if (entry.id === POINT_NAMES) return entry;
        const fields = { ...entry };
        if (hideGuides) delete fields.markLine;
        else if (text !== undefined && fields.markLine !== undefined) fields.markLine = guidesWithText(fields.markLine, text);
        if (opacity !== null) fields.itemStyle = { ...parseUnknownRecord(fields.itemStyle), opacity };
        if (pointSize !== null && !hasSizes(view)) fields.symbolSize = 2 * pointSize;
        return fields;
    });
    if (text === undefined) return styled;
    const withText = (part: unknown): EchartOption => {
        const fields = parseUnknownRecord(part) ?? {};
        return { ...fields, textStyle: { ...parseUnknownRecord(fields.textStyle), ...text } };
    };
    if (option.legend !== undefined) styled.legend = withText(option.legend);
    if (isUnknownArray(option.visualMap)) styled.visualMap = option.visualMap.map(withText);
    return styled;
}

function guidesWithText(markLine: unknown, text: EchartOption): EchartOption | undefined {
    const fields = parseUnknownRecord(markLine);
    if (fields === undefined || !isUnknownArray(fields.data)) return fields;
    const data = fields.data.map((entry) => {
        const line = parseUnknownRecord(entry) ?? {};
        return { ...line, label: { ...parseUnknownRecord(line.label), ...text } };
    });
    return { ...fields, data };
}

// ── The names ───────────────────────────────────────────────────────────────

/** The chart with the names of the chosen points, then of the top points. `undefined` for a chart with no numbers on an axis. */
function withNames(
    { option, seriesRows, ranked }: Pick<DerivedChart, "option" | "seriesRows" | "ranked">,
    { view, table, shown, size }: LookInput,
): { readonly option: EchartOption; readonly names: readonly string[] } | undefined {
    const [across, up] = [axisIn(option, "x"), axisIn(option, "y")];
    if (!isNumeric(across) || !isNumeric(up)) return undefined;
    // The names have their places in the units of the drawn axis, thus a log axis counts in decades.
    const [toX, toY] = [unitsOf(across), unitsOf(up)];
    const places = new Map<number, readonly [number, number]>();
    const [xs, ys]: [number[], number[]] = [[], []];
    const series = seriesOf(option);
    for (const [index, { data }] of series.entries()) {
        const rows = seriesRows[index];
        if (rows === undefined || !isUnknownArray(data)) continue;
        for (const [item, entry] of data.entries()) {
            const [x, y] = itemPlace(entry) ?? [Number.NaN, Number.NaN];
            const place = [toX.drawn(x), toY.drawn(y)] as const;
            if (!Number.isFinite(place[0]) || !Number.isFinite(place[1])) continue;
            xs.push(place[0]);
            ys.push(place[1]);
            places.set(rows[item] ?? -1, place);
        }
    }
    const others = series.filter(({ id }) => id !== POINT_NAMES);
    if (xs.length === 0) {
        const { [SIZED_SERIES_MEMBER]: _sized, ...rest } = option;
        return { option: { ...rest, series: others }, names: [] };
    }
    const plot: PlotRange = { x: rangeOf(across, xs, toX), y: rangeOf(up, ys, toY) };
    const texts = new Map(chosenPlaces(view, shown).map(({ place, name }) => [place, name]));
    const inPlot = (place: number): boolean => {
        const [x, y] = places.get(place) ?? [Number.NaN, Number.NaN];
        return x >= plot.x.min && x <= plot.x.max && y >= plot.y.min && y <= plot.y.max;
    };
    const column = "label" in view.chart && view.chart.label !== undefined ? table.columns.get(view.chart.label) : undefined;
    let left = ranked === undefined ? 0 : (view.labels.top ?? ranked.count);
    for (const place of ranked?.rows ?? []) {
        if (left === 0) break;
        if (!inPlot(place)) continue;
        left -= 1;
        const name = column === undefined ? undefined : cellOf(column, shown[place] ?? -1);
        if (!texts.has(place) && name !== undefined) texts.set(place, shortText(String(name)));
    }
    const points: NamedPoint[] = [...texts].flatMap(([place, text]) => {
        const at = inPlot(place) ? places.get(place) : undefined;
        return at === undefined ? [] : [{ x: at[0], y: at[1], text }];
    });

    // A chart that names no point stays the chart of a report.
    if (points.length === 0 && option[SIZED_SERIES_MEMBER] === undefined) return { option, names: [] };

    const guided = others.map((entry) => ({ ...entry, markLine: inUnits(entry.markLine, toX, toY) }));
    const pointPx = others.reduce(
        (most, { symbolSize }) => (typeof symbolSize === "number" ? Math.max(most, symbolSize) : most),
        hasSizes(view) ? SIZE_CHANNEL_RANGE_PX[1] : 0,
    );
    // The runtime can end an open linear axis at the largest point. It ends a log axis at a whole decade.
    const top = typeof up.max === "number" || toY.isLog ? plot.y.max : ys.reduce((most, y) => Math.max(most, y), plot.y.min);
    const { textSize } = view.look;
    const textShare = VIEW_TEXT_PX[textSize ?? "medium"] / CHART_PAGE_TEXT_PX;
    const build = (page: NameFrame): EchartOption[] => {
        const frame = { ...page, textPx: page.textPx * textShare };
        const anchors = placeLeaderNames(points, { xs, ys, pointPx }, plot, VOLCANO_NAME_SIDES, top, frame, guideBoxes(guided, plot, frame)).map(
            (name) => name && { ...name, x: toX.value(name.x), y: toY.value(name.y) },
        );
        const named = points.map((point) => ({ ...point, x: toX.value(point.x), y: toY.value(point.y) }));
        return pointNameSeries(named, anchors, textSize === null ? undefined : frame.textPx);
    };
    // An app draws one size, and only the page has exports.
    const text = size === undefined ? sizedSeries([POINT_NAMES], build) : { page: build(frameOf(size)), member: {} };
    const drawn = text.page
        .flatMap(({ data }) => (isUnknownArray(data) ? data : []))
        .flatMap((item) => {
            const name = parseUnknownRecord(item)?.name;
            return typeof name === "string" ? [name] : [];
        });
    return { option: { ...option, ...text.member, series: [...others, ...text.page] }, names: drawn };
}

function frameOf({ widthPx, heightPx }: ChartSize): NameFrame {
    return {
        widthPx: Math.max(1, widthPx - AROUND_PLOT.widthPx),
        heightPx: Math.max(1, heightPx - AROUND_PLOT.heightPx),
        textPx: CHART_PAGE_TEXT_PX,
    };
}

/** The place in the rows of the chart of each chosen point that the filters keep, in the order of the view. */
function chosenPlaces({ labels }: ChartView, shown: readonly number[]): { readonly place: number; readonly name: string }[] {
    if (labels.points.length === 0) return [];
    const wanted = new Set(labels.points.map(({ row }) => row));
    const found = new Map<number, number>();
    for (const [place, row] of shown.entries()) if (wanted.has(row)) found.set(row, place);
    return labels.points.flatMap(({ row, name }) => {
        const place = found.get(row);
        return place === undefined ? [] : [{ place, name: shortText(name) }];
    });
}

/** The guide lines at their places in the drawn units. */
function inUnits(markLine: unknown, x: AxisUnits, y: AxisUnits): EchartOption | undefined {
    const fields = parseUnknownRecord(markLine);
    if (!isUnknownArray(fields?.data)) return undefined;
    const data = fields.data.map((entry) => {
        const line = parseUnknownRecord(entry) ?? {};
        const [across, up] = [
            typeof line.xAxis === "number" ? x.drawn(line.xAxis) : undefined,
            typeof line.yAxis === "number" ? y.drawn(line.yAxis) : undefined,
        ];
        return { ...line, xAxis: across, yAxis: up };
    });
    return { ...fields, data };
}

type AxisUnits = { readonly drawn: (value: number) => number; readonly value: (drawn: number) => number; readonly isLog: boolean };

const LINEAR: AxisUnits = { drawn: (value) => value, value: (drawn) => drawn, isLog: false };
const LOG: AxisUnits = { drawn: Math.log10, value: (drawn) => Number((10 ** drawn).toPrecision(12)), isLog: true };

const unitsOf = ({ type }: EchartOption): AxisUnits => (type === "log" ? LOG : LINEAR);

/** The range of an axis in its drawn units. An end that the option leaves open goes to the round number where the runtime ends the axis. */
function rangeOf({ min, max }: EchartOption, values: readonly number[], { drawn, isLog }: AxisUnits): { readonly min: number; readonly max: number } {
    const [stated, end] = [min, max].map((limit) => (typeof limit === "number" ? drawn(limit) : undefined));
    let [low, high] = [stated ?? Number.POSITIVE_INFINITY, end ?? Number.NEGATIVE_INFINITY];
    for (const value of values) {
        if (stated === undefined && value < low) low = value;
        if (end === undefined && value > high) high = value;
    }
    if (isLog) {
        // The runtime widens one value by half of its exponent on each side or more, and the value 1 by one decade, also past a limit.
        if (low === 0 && high === 0) return { min: 0, max: 1 };
        if (low === high) [low, high] = [low - Math.abs(low) / 2, low + Math.abs(low) / 2];
        return { min: stated ?? Math.floor(low), max: end ?? Math.ceil(high) };
    }
    const [roundLow, roundHigh] = roundExtent(low, high);
    return { min: stated ?? roundLow, max: end ?? roundHigh };
}
