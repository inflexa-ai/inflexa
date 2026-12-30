/**
 * The settings of a view on its derived chart: the limits and the scale of the axes, the hidden groups, the look, and the
 * names beside the points. The settings mean the same for each chart of points and for each chart of marks, thus they
 * change the option and not the builders.
 *
 * Browser-safe.
 */

import { err, ok, type Result } from "neverthrow";

import { ChartSettingsSchema, isSet, undrawnSettings } from "../contracts/view-charts.js";
import { CHART_SETTINGS, updateWith, VIEW_CHARTS, withoutSettings, type ChartSetting, type ViewChart, type ViewChartType } from "../contracts/view.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { barSlot, boxSlot, isGuideCarrier, slotAxis, type DerivedChart, type EchartOption, type SeriesRows } from "./chart.js";
import { SIZED_SERIES_MEMBER, STEM_RENDERER } from "./chart-renderers.js";
import { CHART_PAGE_TEXT_PX, SIZE_CHANNEL_RANGE_PX } from "./design.js";
import { axisNameFields, categoryName, itemPlace, roundExtent, toNumber } from "./figures/common.js";
import { KEY_ARROW } from "./figures/embedding.js";
import { GUIDE_LABEL, LEAD_VARIANT_NAME } from "./figures/locuszoom.js";
import { countText, guideBoxes, POINT_NAMES, pointNameSeries, seriesOf, sizedSeries } from "./figures/dense.js";
import { placeLeaderNames, type NamedPoint, type NameFrame, type PlotRange } from "./figures/label-room.js";
import { VOLCANO_NAME_SIDES } from "./figures/volcano.js";
import { bracketSeries, P_BRACKETS, placeBrackets, type GroupTest, type MarkSlot } from "./p-brackets.js";
import { LEFT_OUT, shortText, type ViewFacts } from "./view-facts.js";
import { cellOf, chartParts, checkedRows, type ChartView, type ViewTable } from "./view-rows.js";

/** The charts of marks. A mark covers a part of an axis, and it can be in the limits with both of its ends outside. */
type MarkChart = Extract<ViewChart, { type: "bar" | "stacked-bar" | "normalized-bar" | "waterfall" | "line" | "histogram" | "box" | "violin" | "swimmer" }>;
const MARK_CHARTS: ReadonlySet<ViewChartType> = new Set<MarkChart["type"]>([
    "bar",
    "stacked-bar",
    "normalized-bar",
    "waterfall",
    "line",
    "histogram",
    "box",
    "violin",
    "swimmer",
]);
const isMarkChart = (chart: ViewChart): chart is MarkChart => MARK_CHARTS.has(chart.type);

const markChartOf = (chart: ViewChart): MarkChart | undefined => (isMarkChart(chart) ? chart : undefined);

const isHorizontal = (chart: ViewChart): boolean => chartParts(chart).orientation === "horizontal";

export const withAxesSwapped = (option: EchartOption): EchartOption => ({ ...option, xAxis: option.yAxis, yAxis: option.xAxis });

/** The text sizes of a view, in pixels. */
export const VIEW_TEXT_PX = { small: 10, medium: CHART_PAGE_TEXT_PX, large: 15 } as const;

/** The size of a chart in pixels, with the labels of its axes. */
export type ChartSize = { readonly widthPx: number; readonly heightPx: number };

/** The room of a chart of the page outside of its plot. A chart with fewer parts around the plot has a larger plot, and its names stay clear. */
const AROUND_PLOT = { widthPx: 140, heightPx: 115 };

export type LookedChart = Pick<DerivedChart, "option" | "seriesRows"> & {
    readonly seriesGroups: readonly (string | null | undefined)[];
    /** The names beside the points that the settings place. A figure can write names of its own. */
    readonly names: readonly string[];
    readonly leftOut: ViewFacts["leftOut"];
    /** The items that a log scale of the view leaves out. */
    readonly offLogAxis: number;
};

type LookInput = {
    readonly view: ChartView;
    readonly table: ViewTable;
    readonly shown: readonly number[];
    readonly tests: readonly GroupTest[];
    readonly size: ChartSize | undefined;
};

const NO_LIMITS = { min: null, max: null, log: false } as const;

type LeftOut = ViewFacts["leftOut"][number];

const isGroup = (member: string): member is LeftOut => LEFT_OUT.some((group) => group === member);

/** The groups of settings that hold no default. */
const setGroups = (view: ChartView): Set<LeftOut> => new Set(groupsOf(CHART_SETTINGS.filter((place) => isSet(view, place))));

const groupsOf = (settings: readonly ChartSetting[]): LeftOut[] => settings.map((place) => place.slice(0, `${place}.`.indexOf("."))).filter(isGroup);

/** The view with no setting that its type does not draw. A stored view can hold one, for example from the type before. */
function drawableView(view: ChartView, undrawn: readonly ChartSetting[]): ChartView {
    if (undrawn.length === 0) return view;
    const { axes, camera, labels, look } = view;
    return { ...view, ...ChartSettingsSchema.parse(updateWith("table", { axes, camera, labels, look }, withoutSettings(undrawn))) };
}

/** Whether the figure sets the text size of its picture as a whole, because it has more than one plot, or none with axes of numbers. */
export const sizesWholeText = (type: ViewChartType): boolean => !VIEW_CHARTS[type].settings.some((place) => place === "axes.x.min" || place === "axes.y.min");

/**
 * The group of each series as the facts name it: null for the rows with no group, and `undefined` for a series that is no
 * group. The name of a series is for a legend, thus it can hold the count of the group, and a space for an underscore.
 */
function groupsOfSeries({ option, seriesRows, statedGroups, groups = [] }: DerivedChart, { view, table, shown }: LookInput): LookedChart["seriesGroups"] {
    const column = "group" in view.chart && view.chart.group !== undefined ? table.columns.get(view.chart.group) : undefined;
    return seriesOf(option).map(({ name }, index) => {
        const stated = statedGroups[index];
        if (stated !== undefined) return stated;
        const rows = seriesRows[index];
        if (rows === undefined) return undefined;
        const ofFigure = groups.find((group) => name === group.name || name === `${group.name} (${countText(group.rows)})`);
        if (ofFigure !== undefined) return ofFigure.name;
        const first = firstRow(rows);
        if (column === undefined || first === undefined) return undefined;
        const value = cellOf(column, shown[first] ?? -1);
        if (value === undefined) return null;
        return name === categoryName(value) ? String(value) : undefined;
    });
}

function firstRow(rows: SeriesRows): number | undefined {
    return rows instanceof Uint32Array ? rows[0] : rows.find(({ length }) => length > 0)?.[0];
}

/** Draw the settings of a view on its chart. The error is a sentence for the reader of a refusal. */
export function drawSettings(derived: DerivedChart, { view: given, ...rest }: LookInput): Result<LookedChart, string> {
    const undrawn = undrawnSettings(given.chart.type, given);
    const { axes, ...view } = drawableView(given, undrawn);
    // The titles change no mark, thus the other settings draw first.
    const input = { ...rest, view: { ...view, axes: { x: { ...axes.x, title: undefined }, y: { ...axes.y, title: undefined } } } };
    const marks = markChartOf(given.chart);
    const looked = marks === undefined ? drawPointSettings(derived, input) : drawOnUpright(derived, marks, input);
    const never = new Set<LeftOut>([...groupsOf(undrawn), ...(given.selection === null ? [] : (["selection"] as const))]);
    return looked.map((one) => ({
        ...one,
        option: withTitles(one.option, given.chart, axes),
        leftOut: LEFT_OUT.filter((member) => never.has(member) || one.leftOut.includes(member)),
    }));
}

/** The option with the titles of the view. The axis of a title is the first one of `y`, and on x the first one with a name, because a figure can name the x of its lowest plot. */
function withTitles(option: EchartOption, chart: ViewChart, axes: ChartView["axes"]): EchartOption {
    const titled = { ...option };
    for (const axis of AXES) {
        const { title } = axes[axis];
        if (typeof title !== "string") continue;
        const across = (axis === "x") !== isHorizontal(chart);
        const key = across ? "xAxis" : "yAxis";
        const drawn = option[key];
        const all = (isUnknownArray(drawn) ? drawn : [drawn]).map((one) => parseUnknownRecord(one) ?? {});
        const named = across
            ? Math.max(
                  0,
                  all.findIndex(({ name }) => typeof name === "string"),
              )
            : 0;
        const next = all.map((fields, index) => {
            if (index !== named) return fields;
            const arrow = typeof fields.name === "string" && fields.name.endsWith(KEY_ARROW) ? KEY_ARROW : "";
            return { ...axisNameFields(across ? "x" : "y", title), ...fields, name: `${title}${arrow}` };
        });
        titled[key] = isUnknownArray(drawn) ? next : next[0];
    }
    return titled;
}

/** The settings read the category on x and the value on y, as the view names them. */
function drawOnUpright(derived: DerivedChart, marks: MarkChart, input: LookInput): Result<LookedChart, string> {
    const seriesGroups = groupsOfSeries(derived, input);
    if (!isHorizontal(marks)) return drawMarkSettings(derived, marks, seriesGroups, input);
    const upright = { ...derived, option: withAxesSwapped(derived.option) };
    return drawMarkSettings(upright, marks, seriesGroups, input).map((looked) => ({ ...looked, option: withAxesSwapped(looked.option) }));
}

/** Draw the axes, the hidden groups, the look, and the names on a chart whose items have one place each. */
function drawPointSettings(derived: DerivedChart, input: LookInput): Result<LookedChart, string> {
    const { table } = input;
    const view = onCamera(input.view);
    const seriesGroups = groupsOfSeries(derived, input);
    const leftOut = setGroups(input.view);

    const chosen = checkedRows(view.labels.points, view, table);
    if (chosen.isErr()) return err(chosen.error);

    const scaled = leftOut.has("axes") || leftOut.has("camera") ? withAxes(derived, view, "point", (limits) => holdsPoint(derived, limits)) : undefined;
    if (scaled?.isErr() === true) return err(scaled.error);
    const onAxes = scaled?._unsafeUnwrap();
    if (onAxes !== undefined) {
        leftOut.delete("axes");
        if (showsCamera(onAxes, view)) leftOut.delete("camera");
    }

    const hidden = withoutGroups({ option: onAxes ?? derived.option, seriesRows: derived.seriesRows, seriesGroups }, view.look.hiddenGroups);
    const option = withStyle(hidden, view);
    if (view.look.pointSize === null || !hasSizes(view)) leftOut.delete("look");

    // A Manhattan plot places the names of its leads itself, on sides of its own, until a setting moves the points or the names.
    const isPlaced = view.chart.type === "manhattan" && !VIEW_CHARTS.manhattan.settings.some((place) => isSet(input.view, place));
    const isRanked = derived.ranked !== undefined && !isPlaced;
    const named = isRanked || view.labels.points.length > 0 ? withNames({ ...derived, option, seriesRows: hidden.seriesRows }, input) : undefined;
    if (named !== undefined && (isRanked || view.labels.top === null)) leftOut.delete("labels");
    const drawn = named ?? { option, names: [] };
    // The names are a series of their own, and each series has an entry in both lists.
    const series = seriesOf(drawn.option);
    return ok({
        ...drawn,
        seriesRows: series.map((_entry, index) => hidden.seriesRows[index]),
        seriesGroups: series.map((_entry, index) => seriesGroups[index]),
        leftOut: [...leftOut],
        offLogAxis: offLogAxis(derived, view),
    });
}

/** Draw the axes, the hidden groups, the look, and the p values on a chart of marks. */
function drawMarkSettings(derived: DerivedChart, chart: MarkChart, seriesGroups: LookedChart["seriesGroups"], input: LookInput): Result<LookedChart, string> {
    const { view } = input;
    const leftOut = setGroups(view);
    if (chartParts(chart).tests !== undefined) leftOut.add("tests");
    const { axes, isWhole } = drawableAxes(derived.option, chart, input);
    const scaled = leftOut.has("axes") ? withAxes(derived, { ...view, axes }, "mark", (limits) => holdsMark(derived.option, chart, input, limits)) : undefined;
    if (scaled?.isErr() === true) return err(scaled.error);
    if (isWhole) leftOut.delete("axes");

    const hidden = withoutGroups({ option: scaled?._unsafeUnwrap() ?? derived.option, seriesRows: derived.seriesRows, seriesGroups }, view.look.hiddenGroups);
    const hasPoints = seriesOf(derived.option).some(({ type }, index) => type === "scatter" && derived.seriesRows[index] !== undefined);
    if (hasPoints || (view.look.pointSize === null && view.look.samples !== true)) leftOut.delete("look");
    const styled = { option: withStyle(hidden, view), seriesRows: hidden.seriesRows, seriesGroups };
    // A test of two categories read the rows of each group, thus it is not true while the plot hides one.
    const tests = hidden.seriesRows === derived.seriesRows ? input.tests : input.tests.filter(({ category }) => category !== undefined);
    const tested = withBrackets(styled, chart, { ...input, tests });
    if (tested !== undefined) leftOut.delete("tests");
    return ok({ ...(tested ?? styled), names: [], leftOut: [...leftOut], offLogAxis: offLogAxis(derived, { axes }) });
}

/** The items with a value of 0 or less on an axis that the view makes a log axis. */
function offLogAxis({ option, seriesRows }: DerivedChart, { axes }: Pick<ChartView, "axes">): number {
    const logs = AXES.flatMap((axis, index) => (axes[axis].log ? [index] : []));
    if (logs.length === 0) return 0;
    return seriesOf(option)
        .flatMap(({ data }, index) => (seriesRows[index] !== undefined && isUnknownArray(data) ? data : []))
        .filter((item) => {
            const place = parseUnknownRecord(item)?.value ?? item;
            return isUnknownArray(place) && logs.some((index) => (toNumber(place[index]) ?? 1) <= 0);
        }).length;
}

/** The view with the ends of its camera as the limits of the axes. */
function onCamera(view: ChartView): ChartView {
    const { camera, axes } = view;
    if (camera === null) return view;
    const [x, y] = [camera.x, camera.y].map(([min, max]) => ({ min, max }));
    return { ...view, axes: { x: { ...axes.x, ...x }, y: { ...axes.y, ...y } } };
}

/** Whether both axes end where the camera ends. A log axis has no place for an end at 0 or less. */
function showsCamera(option: EchartOption, { camera }: ChartView): boolean {
    return camera !== null && AXES.every((axis) => [axisIn(option, axis).min, axisIn(option, axis).max].every((end, at) => end === camera[axis][at]));
}

const hasSizes = ({ chart }: ChartView): boolean => "size" in chart && chart.size !== undefined;

// ── The axes ────────────────────────────────────────────────────────────────

const AXES = ["x", "y"] as const;
type AxisName = (typeof AXES)[number];
const optionKey = (axis: AxisName): "xAxis" | "yAxis" => (axis === "x" ? "xAxis" : "yAxis");
/** The axis of the plot. A chart can have a second, hidden axis, which gives the points of a group their places. */
const axisIn = (option: EchartOption, axis: AxisName): EchartOption => {
    const drawn = option[optionKey(axis)];
    return parseUnknownRecord(isUnknownArray(drawn) ? drawn[0] : drawn) ?? {};
};
const besideAxis = (option: EchartOption, axis: AxisName, fields: EchartOption): unknown => {
    const drawn = option[optionKey(axis)];
    return isUnknownArray(drawn) ? [fields, ...drawn.slice(1)] : fields;
};
/** Whether an item of the option has its place inside the ends that the axes state. An item with no place in numbers is. */
export function isInPlot(option: EchartOption, item: unknown): boolean {
    const place = itemPlace(item);
    return AXES.every((axis, index) => {
        const { min, max } = axisIn(option, axis);
        const at = place?.[index];
        return at === undefined || !((typeof min === "number" && at < min) || (typeof max === "number" && at > max));
    });
}

/** The other axes with the same ends: a track under the plot lies on the x of the plot. */
const withSharedEnds = (option: EchartOption, axis: AxisName, fields: EchartOption): unknown => {
    const axes = besideAxis(option, axis, fields);
    if (axis === "y" || !isUnknownArray(axes)) return axes;
    return axes.map((entry, index) => (index === 0 ? entry : { ...parseUnknownRecord(entry), min: fields.min, max: fields.max }));
};
const isNumeric = ({ type }: EchartOption): boolean => type === "value" || type === "log";

/** The part of an axis that draws. A log axis has no place for a value at 0 or less. */
type AxisLimits = { readonly low: number; readonly high: number; readonly isLog: boolean };

const OPEN = { low: Number.NEGATIVE_INFINITY, high: Number.POSITIVE_INFINITY };

/** Whether some part from one value to the other draws. */
const isDrawn = (from: number, to: number, { low, high, isLog }: AxisLimits): boolean => (!isLog || to > 0) && to >= low && from <= high;
const isOpen = ({ low, high, isLog }: AxisLimits): boolean => low === OPEN.low && high === OPEN.high && !isLog;

/**
 * The option with the limits and the scale of the view, or `undefined` when an axis with a setting shows no numbers.
 * `holds` says whether the chart has something inside the limits of x and of y.
 */
function withAxes(
    { option }: DerivedChart,
    { axes }: Pick<ChartView, "axes">,
    item: "point" | "mark",
    holds: (limits: readonly AxisLimits[]) => boolean,
): Result<EchartOption | undefined, string> {
    const drawn = { ...option };
    const limits: AxisLimits[] = [];
    for (const axis of AXES) {
        const fields = axisIn(option, axis);
        const { min, max, log } = axes[axis];
        if (min === null && max === null && !log) {
            limits.push({ ...OPEN, isLog: fields.type === "log" });
            continue;
        }
        if (!isNumeric(fields)) return ok(undefined);
        const type = log ? "log" : fields.type;
        const limit = (value: unknown): number | undefined => (typeof value !== "number" || (type === "log" && value <= 0) ? undefined : value);
        const [low, high] = [limit(min), limit(max)];
        // The interval of a figure divides the range of the figure.
        const { interval, ...rest } = fields;
        const kept = low === undefined && high === undefined && !log ? { interval } : {};
        drawn[optionKey(axis)] = withSharedEnds(option, axis, { ...rest, ...kept, type, min: low ?? limit(fields.min), max: high ?? limit(fields.max) });
        limits.push({ low: low ?? OPEN.low, high: high ?? OPEN.high, isLog: type === "log" });
    }
    drawn.series = seriesOf(option).map((entry) => {
        const fields = { ...entry };
        if (entry.markLine !== undefined) fields.markLine = guidesOnAxes(entry.markLine, drawn);
        // The runtime clips each series but a custom one. The renderer of a stem reads the plot itself.
        if (entry.type === "custom" && entry.renderItem !== STEM_RENDERER) fields.clip = true;
        return fields;
    });
    if (holds(limits)) return ok(drawn);
    return err(`no ${item} is inside the limits of the axes (${AXES.map((axis) => limitsText(axis, axes[axis])).join(", ")}); nothing was drawn`);
}

function holdsPoint({ option, seriesRows }: DerivedChart, limits: readonly AxisLimits[]): boolean {
    const inLimits = (item: unknown, isStem: boolean): boolean => {
        const place = parseUnknownRecord(item)?.value ?? item;
        if (!isUnknownArray(place)) return false;
        return limits.every((axis, index) => {
            const at = numberIn(place[index]);
            // An axis with no limit can hold categories, and a stem goes from 0 to its head.
            return isOpen(axis) || (isStem && index === 1 ? isDrawn(Math.min(0, at), Math.max(0, at), axis) : isDrawn(at, at, axis));
        });
    };
    return seriesOf(option).some(
        ({ data, renderItem }, index) =>
            seriesRows[index] !== undefined && isUnknownArray(data) && data.some((item) => inLimits(item, renderItem === STEM_RENDERER)),
    );
}

/** The settings of the axes that a chart of marks draws, and whether these are all of them. */
function drawableAxes(
    option: EchartOption,
    chart: MarkChart,
    { view, table, shown }: LookInput,
): { readonly axes: ChartView["axes"]; readonly isWhole: boolean } {
    const values = "y" in chart && chart.y !== undefined ? table.columns.get(chart.y) : undefined;
    const hasLog = (): boolean => {
        if (chart.type === "line") return true;
        // A bar starts at 0, and the bins have one width on a straight axis.
        if (chart.type !== "box" || values === undefined) return false;
        return shown.every((row) => (toNumber(cellOf(values, row)) ?? 1) > 0);
    };
    const drawable = (axis: AxisName): ChartView["axes"][AxisName] => {
        const set = view.axes[axis];
        if (!isNumeric(axisIn(option, axis))) return NO_LIMITS;
        return { ...set, log: set.log && hasLog() };
    };
    const axes = { x: drawable("x"), y: drawable("y") };
    return { axes, isWhole: JSON.stringify(axes) === JSON.stringify({ x: view.axes.x, y: view.axes.y }) };
}

const numberIn = (value: unknown): number => toNumber(value) ?? Number.NaN;

type Extent = readonly [number, number];
const ANYWHERE: Extent = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];

/** Whether a mark has a part inside the limits of x and of y. */
function holdsMark(option: EchartOption, chart: MarkChart, input: LookInput, [x, y]: readonly AxisLimits[]): boolean {
    if (x === undefined || y === undefined) return false;
    return markExtents(option, chart, input).some(([across, up]) => isDrawn(...across, x) && isDrawn(...up, y));
}

/** The part of the x axis and of the y axis that each mark covers. */
function markExtents(option: EchartOption, chart: MarkChart, { table, shown }: LookInput): (readonly [Extent, Extent])[] {
    const marks = seriesOf(option).filter(({ type }) => type === "bar" || type === "line");
    const pairs = marks.map(({ data }) => (isUnknownArray(data) ? data.map((item) => parseUnknownRecord(item)?.value ?? item).filter(isUnknownArray) : []));
    switch (chart.type) {
        case "bar":
        case "waterfall":
            return pairs
                .flat()
                .map((pair) => pair[isHorizontal(chart) ? 0 : 1])
                .map((value) => [ANYWHERE, [Math.min(0, numberIn(value)), Math.max(0, numberIn(value))]]);
        case "stacked-bar":
        case "normalized-bar": {
            const ends: [number, number][] = [];
            for (const value of marks.flatMap(({ data }) => (isUnknownArray(data) ? [...data.entries()] : []))) {
                const [category, part] = value;
                const [low, high] = ends[category] ?? [0, 0];
                const size = toNumber(part) ?? 0;
                ends[category] = [low + Math.min(0, size), high + Math.max(0, size)];
            }
            return ends.map((extent) => [ANYWHERE, extent]);
        }
        case "histogram": {
            const [first = []] = pairs;
            // One bin alone holds one value.
            const half = first.length < 2 ? 0 : (numberIn(first[1]?.[0]) - numberIn(first[0]?.[0])) / 2;
            const isStacked = marks.some(({ stack }) => stack !== undefined);
            return first.flatMap(([center], bin) => {
                const counts = pairs.map((bins) => numberIn(bins[bin]?.[1]));
                const top = isStacked ? counts.reduce((sum, count) => sum + count, 0) : Math.max(...counts);
                const across: Extent = [numberIn(center) - half, numberIn(center) + half];
                return top === 0 ? [] : [[across, [0, top]]];
            });
        }
        case "line":
            return pairs.flatMap((points) =>
                points.map((point, index) => {
                    const next = points[index + 1] ?? point;
                    const extentOf = (axis: 0 | 1): Extent => {
                        const ends = [point[axis], next[axis]];
                        if (ends.some((end) => typeof end === "string" && toNumber(end) === null)) return ANYWHERE;
                        const numbers = ends.flatMap((end) => toNumber(end) ?? []);
                        return [Math.min(...numbers), Math.max(...numbers)];
                    };
                    return [extentOf(0), extentOf(1)] as const;
                }),
            );
        case "swimmer":
            return seriesOf(option)
                .flatMap(({ type, data }) =>
                    isUnknownArray(data) ? data.filter(isUnknownArray).map((item) => (type === "custom" ? item.slice(0, 2) : [item[0], item[0]])) : [],
                )
                .map(([start, end]) => [[numberIn(start), numberIn(end)], ANYWHERE]);
        case "violin":
        case "box": {
            const column = table.columns.get(chart.y);
            const slots = new Map<string, [number, number]>();
            const [category, group] = [table.columns.get(chart.x), chart.group === undefined ? undefined : table.columns.get(chart.group)];
            for (const row of shown) {
                const value = column === undefined ? null : toNumber(cellOf(column, row));
                if (value === null) continue;
                const key = JSON.stringify([category, group].map((of) => (of === undefined ? null : (cellOf(of, row) ?? null))));
                const slot = slots.get(key);
                slots.set(key, slot === undefined ? [value, value] : [Math.min(slot[0], value), Math.max(slot[1], value)]);
            }
            return [...slots.values()].map((extent) => [ANYWHERE, extent]);
        }
        default: {
            const unhandled: never = chart;
            throw new Error(`unhandled chart of marks: ${JSON.stringify(unhandled)}`);
        }
    }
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

/** Says if a view hides a group. An app knows a long name only as the facts cut it. */
export function groupHider(hiddenGroups: readonly (string | null)[]): (group: string | null) => boolean {
    const hidden = new Set(hiddenGroups);
    return (group) => hidden.has(group) || (group !== null && hidden.has(shortText(group)));
}

/** The chart with nothing in each hidden group. Its series stay, thus the other groups keep their colors and the guide lines stay. */
function withoutGroups(
    { option, seriesRows, seriesGroups }: Pick<LookedChart, "option" | "seriesRows" | "seriesGroups">,
    hiddenGroups: readonly (string | null)[],
): Pick<DerivedChart, "option" | "seriesRows"> {
    const hides = groupHider(hiddenGroups);
    const isHidden = seriesGroups.map((group) => group !== undefined && hides(group));
    if (!isHidden.includes(true)) return { option, seriesRows };
    const series = seriesOf(option);
    const shownNames = new Set(series.filter((_entry, index) => isHidden[index] !== true).map(({ name }) => name));
    const legend = parseUnknownRecord(option.legend);
    const emptied: EchartOption = { ...option, series: series.map((entry, index) => (isHidden[index] === true ? emptySeries(entry) : entry)) };
    if (isUnknownArray(legend?.data))
        emptied.legend = { ...legend, data: legend.data.filter((entry) => shownNames.has(parseUnknownRecord(entry)?.name ?? entry)) };
    return { option: emptied, seriesRows: seriesRows.map((rows, index) => (isHidden[index] === true ? rows?.slice(0, 0) : rows)) };
}

/** A pair of points in a mark line is the median of a group, and any other line is a guide of the whole chart. */
function emptySeries({ markLine, ...entry }: EchartOption): EchartOption {
    const lines = parseUnknownRecord(markLine)?.data;
    const isMedian = isUnknownArray(lines) && lines.some(isUnknownArray);
    return { ...entry, data: [], markLine: isMedian ? undefined : markLine };
}

function withStyle({ option, seriesRows }: Pick<DerivedChart, "option" | "seriesRows">, view: ChartView): EchartOption {
    const { opacity, pointSize, textSize, hideGrid, hideGuides } = view.look;
    const hasGuides = VIEW_CHARTS[view.chart.type].settings.some((place) => place === "look.hideGuides");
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
    if (sizesWholeText(view.chart.type)) return option;
    const styled: EchartOption = { ...option };
    for (const name of AXES) styled[optionKey(name)] = besideAxis(option, name, axis(axisIn(option, name)));
    styled.series = seriesOf(option).map((entry, index) => {
        // A whisker keeps its ink over a mark of any opacity.
        if (entry.renderItem === STEM_RENDERER) {
            if (opacity === null && pointSize === null) return entry;
            return { ...entry, itemPayload: { opacity: opacity ?? undefined, radiusPx: pointSize ?? undefined } };
        }
        if (entry.id === POINT_NAMES || entry.type === "custom") return entry;
        const fields = { ...entry };
        if (hasGuides && hideGuides && entry.id === GUIDE_LABEL) return { ...entry, data: [] };
        // The lines of a series with no rows are a part of the figure, for example the genes of a locus plot.
        if (hasGuides && hideGuides) fields.markLine = seriesRows[index] === undefined && !isGuideCarrier(entry.id) ? entry.markLine : undefined;
        else if (hasGuides && text !== undefined && fields.markLine !== undefined) fields.markLine = guidesWithText(fields.markLine, text);
        if (text !== undefined && (fields.type === "bar" || parseUnknownRecord(fields.label)?.show === true))
            fields.label = { ...parseUnknownRecord(fields.label), ...text };
        // A series with no rows is a part of the figure, for example its ticks. The lead variant stays apart from the points.
        if (seriesRows[index] === undefined || entry.id === LEAD_VARIANT_NAME) return fields;
        // A label takes the opacity of its point when it states none.
        if (opacity !== null && parseUnknownRecord(fields.label)?.show === true) fields.label = { ...parseUnknownRecord(fields.label), opacity: 1 };
        if (opacity !== null) fields.itemStyle = { ...parseUnknownRecord(fields.itemStyle), opacity };
        if (opacity !== null && fields.type === "line") fields.lineStyle = { ...parseUnknownRecord(fields.lineStyle), opacity };
        if (pointSize !== null && !hasSizes(view) && fields.type === "scatter") fields.symbolSize = 2 * pointSize;
        return fields;
    });
    if (pointSize !== null && !hasSizes(view) && isUnknownArray(option.media)) styled.media = option.media.map((rule) => withoutPointSizes(rule, seriesRows));
    if (text === undefined) return styled;
    const withText = (part: unknown): EchartOption => {
        const fields = parseUnknownRecord(part) ?? {};
        return { ...fields, textStyle: { ...parseUnknownRecord(fields.textStyle), ...text } };
    };
    if (option.legend !== undefined) styled.legend = withText(option.legend);
    if (isUnknownArray(option.visualMap)) styled.visualMap = option.visualMap.map(withText);
    return styled;
}

/** A rule of a square figure sets the size of the points again for each width of the page. */
function withoutPointSizes(rule: unknown, seriesRows: DerivedChart["seriesRows"]): unknown {
    const { option, ...query } = parseUnknownRecord(rule) ?? {};
    const fields = parseUnknownRecord(option);
    if (!isUnknownArray(fields?.series)) return rule;
    const series = fields.series.map((entry, index) => {
        const { symbolSize: _size, ...rest } = parseUnknownRecord(entry) ?? {};
        return seriesRows[index] === undefined ? entry : rest;
    });
    return { ...query, option: { ...fields, series } };
}

function guidesWithText(markLine: unknown, text: EchartOption): EchartOption | undefined {
    const fields = parseUnknownRecord(markLine);
    if (fields === undefined || !isUnknownArray(fields.data)) return fields;
    const data = fields.data.map((entry) => {
        // A line between two points, for example the diagonal of a QQ plot, has no text.
        if (isUnknownArray(entry)) return entry;
        const line = parseUnknownRecord(entry) ?? {};
        return { ...line, label: { ...parseUnknownRecord(line.label), ...text } };
    });
    return { ...fields, data };
}

// ── The p values ────────────────────────────────────────────────────────────

type Styled = Pick<LookedChart, "option" | "seriesRows" | "seriesGroups">;

/** The chart with a bracket for each test, or `undefined` when none draws. */
function withBrackets({ option, seriesRows, seriesGroups }: Styled, chart: MarkChart, { view, table, shown, tests, size }: LookInput): Styled | undefined {
    const categories = axisIn(option, "x").data;
    if (tests.length === 0 || (chart.type !== "bar" && chart.type !== "box") || !isUnknownArray(categories)) return undefined;
    const up = axisIn(option, "y");
    const units = unitsOf(up);
    const marks = markSlots({ option, seriesRows, seriesGroups }, chart, categories.map(String), { table, shown });
    if (marks === undefined) return undefined;
    const slots = marks.slots.map((slot) => ({ ...slot, top: units.drawn(slot.top) }));
    // A straight axis of marks starts at 0 or under it.
    const low = units.isLog ? units.drawn(marks.low) : Math.min(0, marks.low);
    const { textSize } = view.look;
    const build = (page: NameFrame): EchartOption[] => {
        const frame = { ...page, textPx: page.textPx * textShareOf(view) };
        const placed = placeBrackets(tests, slots, (top) => rangeOf(up, [low, top], units), frame, categories.length);
        return bracketSeries(placed, units.value, textSize === null ? undefined : frame.textPx);
    };
    const drawn = size === undefined ? sizedSeries([P_BRACKETS], build) : { page: build(frameOf(size)), member: {} };
    if (drawn.page.length === 0) return undefined;
    const across = isUnknownArray(option.xAxis) ? option.xAxis : [option.xAxis, slotAxis(categories.length)];
    return {
        option: { ...option, ...drawn.member, xAxis: across, series: [...seriesOf(option), ...drawn.page] },
        seriesRows: [...seriesRows, ...drawn.page.map(() => undefined)],
        seriesGroups: [...seriesGroups, ...drawn.page.map(() => undefined)],
    };
}

/** The place and the highest value of each bar or box, and the lowest value of all. `undefined` when each bar is one cell, which no test compares. */
function markSlots(
    { option, seriesRows, seriesGroups }: Styled,
    chart: Extract<MarkChart, { type: "bar" | "box" }>,
    categories: readonly string[],
    { table, shown }: Pick<LookInput, "table" | "shown">,
): { readonly slots: readonly MarkSlot[]; readonly low: number } | undefined {
    const series = seriesOf(option);
    const isBar = chart.type === "bar";
    const lanes = series.flatMap(({ type }, index) => (type === (isBar ? "bar" : "boxplot") ? [index] : []));
    const places = new Map<unknown, number>(categories.map((category, index) => [category, index]));
    const column = chart.y === undefined ? undefined : table.columns.get(chart.y);
    const hasSamples = series.some(({ type }, index) => type === "scatter" && (seriesRows[index]?.length ?? 0) > 0);
    const slots: MarkSlot[] = [];
    let low = Number.POSITIVE_INFINITY;
    let isMean = !isBar;
    for (const [lane, index] of lanes.entries()) {
        const held = seriesRows[index];
        if (held === undefined || held instanceof Uint32Array) continue;
        const { center, width } = isBar ? barSlot(lane, lanes.length) : boxSlot(lane, lanes.length);
        const extents = isBar ? barExtents(series[index], series[index + 1], places) : [];
        for (const [mark, rows] of held.entries()) {
            if (rows.length === 0) continue;
            isMean ||= rows.length > 1;
            const place = isBar ? extents[mark]?.place : mark;
            const category = place === undefined ? undefined : categories[place];
            if (place === undefined || category === undefined) continue;
            let [bottom, top] = extents[mark]?.extent ?? [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
            // A bar shows its values only as samples.
            for (const row of isBar && !hasSamples ? [] : rows) {
                const value = column === undefined ? null : toNumber(cellOf(column, shown[row] ?? -1));
                if (value === null) continue;
                bottom = Math.min(bottom, value);
                top = Math.max(top, value);
            }
            low = Math.min(low, bottom);
            slots.push({ category, place, group: seriesGroups[index], x: place + center, width, top });
        }
    }
    return isMean ? { slots, low } : undefined;
}

/** The category of each bar of a series, and its extent with its whisker, which the series after the bars holds. */
function barExtents(
    bars: EchartOption | undefined,
    whiskers: EchartOption | undefined,
    places: ReadonlyMap<unknown, number>,
): { readonly place: number | undefined; readonly extent: Extent }[] {
    const itemsOf = (entry: EchartOption | undefined): (readonly unknown[])[] => (isUnknownArray(entry?.data) ? entry.data.filter(isUnknownArray) : []);
    const ends = new Map(whiskers?.type === "custom" ? itemsOf(whiskers).map(([place, _mean, ...reach]) => [place, reach.slice(0, 2)]) : []);
    return itemsOf(bars).map(([category, mean]) => {
        const place = places.get(category);
        const reach = [0, mean, ...(ends.get(place) ?? [])].filter((value) => typeof value === "number");
        return { place, extent: [Math.min(...reach), Math.max(...reach)] };
    });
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
    const printed = new Map<number, unknown>();
    const [xs, ys]: [number[], number[]] = [[], []];
    const series = seriesOf(option);
    for (const [index, { data, label }] of series.entries()) {
        const rows = seriesRows[index];
        const printsNames = parseUnknownRecord(label)?.show === true;
        if (rows === undefined || !isUnknownArray(data)) continue;
        for (const [item, entry] of data.entries()) {
            const [x, y] = itemPlace(entry) ?? [Number.NaN, Number.NaN];
            const place = [toX.drawn(x), toY.drawn(y)] as const;
            if (!Number.isFinite(place[0]) || !Number.isFinite(place[1])) continue;
            xs.push(place[0]);
            ys.push(place[1]);
            const name = printsNames ? parseUnknownRecord(entry)?.name : undefined;
            if (rows instanceof Uint32Array) {
                const row = rows[item] ?? -1;
                places.set(row, place);
                if (printsNames) printed.set(row, name);
            } else {
                for (const row of rows[item] ?? []) {
                    places.set(row, place);
                    if (printsNames) printed.set(row, name);
                }
            }
        }
    }
    const others = series.filter(({ id }) => id !== POINT_NAMES);
    if (xs.length === 0) {
        const { [SIZED_SERIES_MEMBER]: _sized, ...rest } = option;
        return { option: { ...rest, series: others }, names: [] };
    }
    const plot: PlotRange = { x: rangeOf(across, xs, toX), y: rangeOf(up, ys, toY) };
    const texts = new Map(chosenPlaces(view, shown).flatMap(({ place, name }) => (printed.get(place) === name ? [] : [[place, name] as const])));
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
    const build = (page: NameFrame): EchartOption[] => {
        const frame = { ...page, textPx: page.textPx * textShareOf(view) };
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

const textShareOf = ({ look }: ChartView): number => VIEW_TEXT_PX[look.textSize ?? "medium"] / CHART_PAGE_TEXT_PX;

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
