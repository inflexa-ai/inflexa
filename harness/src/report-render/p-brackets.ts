/**
 * The p values that a run computed, as brackets over the groups that each test compares. The chart computes no test,
 * and it draws a p value only when it is true for the drawn rows.
 *
 * Browser-safe.
 */

import { err, ok, type Result } from "neverthrow";

import { readTableCell } from "../contracts/table-cell.js";
import { OVER_POINTS_Z, type EchartOption } from "./chart.js";
import { CHART_INK } from "./design.js";
import { pText } from "./figures/forest.js";
import { textWidthPx, type NameFrame } from "./figures/label-room.js";
import { smallestPositiveValue } from "./number-format.js";
import { shortText } from "./view-facts.js";
import { cellOf, chartParts, filterColumns, shownRows, type ChartView, type ViewColumn, type ViewTable } from "./view-rows.js";

/** The id of the series of the brackets. */
export const P_BRACKETS = "p brackets";

/** `first` and `second` are values of X, or values of the group inside the X value `category`. */
export type GroupTest = { readonly first: string; readonly second: string; readonly category: string | undefined; readonly text: string };

/** The tests of the drawn rows. There are none when the table of the tests cannot say which of its tests these rows had. The error is a sentence for the reader of a refusal. */
export function groupTests(view: ChartView, table: ViewTable | undefined): Result<readonly GroupTest[], string> {
    const { tests } = chartParts(view.chart);
    if (tests === undefined || table === undefined) return ok([]);
    const columnOf = (name: string | undefined): ViewColumn | undefined => (name === undefined ? undefined : table.columns.get(name));
    const [first, second, p, category] = [tests.first, tests.second, tests.p, tests.category].map(columnOf);
    const missing = [tests.first, tests.second, tests.p, tests.category].filter((name) => name !== undefined && !table.columns.has(name));
    if (first === undefined || second === undefined || p === undefined || missing.length > 0) {
        return err(`the table of the tests has no column ${missing.map((name) => shortText(String(name), 80)).join(", ")}; nothing was drawn`);
    }

    const cells = Array.from({ length: table.rowCount }, (_, row) => cellOf(p, row));
    const values = cells.map(pValueOf);
    const wrong = cells.find((cell, row) => cell !== undefined && values[row] === undefined);
    if (wrong !== undefined) {
        return err(
            `the column ${shortText(tests.p, 80)} of the tests holds ${shortText(String(wrong), 80)}, and a p value is a number from 0 to 1; nothing was drawn`,
        );
    }

    const canPick = view.filters.every(
        (filter) =>
            filter.kind !== "rows" && filter.kind !== "region" && filter.kind !== "sets" && filterColumns(filter).every((column) => table.columns.has(column)),
    );
    const picked = canPick ? shownRows(view, table).unwrapOr([]) : [];
    const bound = smallestPositiveValue(values);
    const pairs = new Set<string>();
    const found: GroupTest[] = [];
    for (const row of picked) {
        const [from, to, inside] = [first, second, category].map((column) => (column === undefined ? undefined : cellOf(column, row)));
        if (from === undefined || to === undefined || (category !== undefined && inside === undefined)) continue;
        const pair = JSON.stringify([...[String(from), String(to)].sort(), inside === undefined ? null : String(inside)]);
        // Two tests of one pair: the plot cannot know which one is meant.
        if (pairs.has(pair)) return ok([]);
        pairs.add(pair);
        const value = values[row];
        if (value === undefined) continue;
        found.push({
            first: String(from),
            second: String(to),
            category: inside === undefined ? undefined : String(inside),
            text: pLabel(pText(value, tests.p, bound)),
        });
    }
    return ok(found);
}

/** A stored 0 prints as a bound, `<0.001`, and it has its sign already. */
function pLabel(text: string): string {
    const [sign = ""] = text;
    return sign === "<" || sign === "≈" ? `p ${sign} ${text.slice(1)}` : `p = ${text}`;
}

function pValueOf(cell: string | number | undefined): number | undefined {
    const read = typeof cell === "string" ? readTableCell(cell) : undefined;
    const value = read?.kind === "number" ? read.value : cell;
    return typeof value === "number" && value >= 0 && value <= 1 ? value : undefined;
}

/** One bar or box: the place of its category, its center and its width in categories, and the height of its highest value in the units of the drawn axis. */
export type MarkSlot = {
    readonly category: string;
    readonly place: number;
    readonly group: string | null | undefined;
    readonly x: number;
    readonly width: number;
    readonly top: number;
};

/** A bracket in the units of the drawn axis. `foot` is the lower end of its two legs, and `top` is over its text. */
type Bracket = { readonly text: string; readonly from: number; readonly to: number; readonly foot: number; readonly y: number; readonly top: number };

type Range = { readonly min: number; readonly max: number };

/** The room of a bracket in pixels: over the values, for its legs, and for its text. */
const GAP_PX = 6;
const LEG_PX = 5;
const TEXT_SHARE = 1.4;

/** Each bracket needs its own look at the others, and a plot has no place for more. */
const MAX_BRACKETS = 200;

/** A taller axis makes each pixel stand for more, thus the brackets need more of it. This many turns reach the end of it. */
const MAX_TURNS = 20;

/**
 * The brackets of the tests over the marks, or none when one of them has no place. `rangeTo` is the range of the drawn
 * axis when the chart reaches up to a height.
 */
export function placeBrackets(
    tests: readonly GroupTest[],
    slots: readonly MarkSlot[],
    rangeTo: (top: number) => Range,
    frame: NameFrame,
    categoryCount: number,
): readonly Bracket[] {
    const spans = tests.length > MAX_BRACKETS ? [] : tests.flatMap((test) => spanOf(test, slots) ?? []);
    if (spans.length === 0) return [];

    const perPx = categoryCount / frame.widthPx;
    const covers = spans
        .sort((a, b) => a.to - a.from - (b.to - b.from) || a.from - b.from)
        .map((span) => {
            const [middle, half] = [(span.from + span.to) / 2, (textWidthPx(span.text, frame.textPx) / 2 + 2) * perPx];
            const [left, right] = [Math.min(span.left, middle - half), Math.max(span.right, middle + half)];
            const under = slots.filter((slot) => slot.x - slot.width / 2 < right && slot.x + slot.width / 2 > left);
            return { ...span, left, right, base: highest(under.map(({ top }) => top)) };
        });
    const high = highest(slots.map(({ top }) => top));

    let range = rangeTo(high);
    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
        const unit = (range.max - range.min) / frame.heightPx;
        const placed: (Bracket & { readonly left: number; readonly right: number })[] = [];
        for (const { text, from, to, left, right, base } of covers) {
            const beside = placed.filter((other) => other.left < right && other.right > left);
            const foot = highest([base, ...beside.map(({ top }) => top)]) + GAP_PX * unit;
            const y = foot + LEG_PX * unit;
            placed.push({ text, from, to, left, right, foot, y, top: y + TEXT_SHARE * frame.textPx * unit });
        }
        const top = highest(placed.map((bracket) => bracket.top));
        if (!(top - high <= (unit * frame.heightPx) / 2)) return [];
        if (top <= range.max) return placed.every(({ foot }) => foot >= range.min) ? placed : [];
        const next = rangeTo(top);
        // A limit of the person ends the axis.
        if (next.max <= range.max) return [];
        range = next;
    }
    return [];
}

const highest = (values: readonly number[]): number => values.reduce((most, value) => Math.max(most, value), Number.NEGATIVE_INFINITY);

type Span = { readonly text: string; readonly from: number; readonly to: number; readonly left: number; readonly right: number };

/** The ends of a test on the plot, or `undefined` when the plot does not show both of its groups. */
function spanOf({ first, second, category, text }: GroupTest, slots: readonly MarkSlot[]): Span | undefined {
    const endsOf = (name: string): readonly MarkSlot[] =>
        slots.filter((slot) => (category === undefined ? slot.category === name : slot.category === category && slot.group === name));
    const [one, other] = [endsOf(first), endsOf(second)];
    if (one.length === 0 || other.length === 0 || first === second) return undefined;
    // A test of two categories stands over the middle of all their groups.
    const [start, end] = [one, other].map(([slot]) => (category === undefined ? slot?.place : slot?.x));
    if (start === undefined || end === undefined) return undefined;
    const [from, to] = [Math.min(start, end), Math.max(start, end)];
    const all = [...one, ...other];
    return {
        text,
        from,
        to,
        left: Math.min(...all.map(({ x, width }) => x - width / 2)),
        right: Math.max(...all.map(({ x, width }) => x + width / 2)),
    };
}

/** The series of the brackets on the hidden axis of the slots. `value` gives the value of a height on the drawn axis. */
export function bracketSeries(brackets: readonly Bracket[], value: (drawn: number) => number, fontSize: number | undefined): EchartOption[] {
    if (brackets.length === 0) return [];
    const at = (x: number, y: number): EchartOption => ({ coord: [x, value(y)] });
    const label: EchartOption = { show: true, position: "top", distance: 2, color: CHART_INK, formatter: "{b}" };
    if (fontSize !== undefined) label.fontSize = fontSize;
    const [last] = [...brackets].sort((a, b) => b.top - a.top);
    return [
        {
            type: "scatter",
            id: P_BRACKETS,
            xAxisIndex: 1,
            silent: true,
            symbolSize: 0,
            z: OVER_POINTS_Z + 1,
            itemStyle: { color: CHART_INK },
            tooltip: { show: false },
            label,
            data: [
                ...brackets.map(({ text, from, to, y }) => ({ name: text, value: [(from + to) / 2, value(y)] })),
                // The axis makes room for a point, and not for a text.
                ...(last === undefined ? [] : [{ value: [(last.from + last.to) / 2, value(last.top)], label: { show: false } }]),
            ],
            markLine: {
                silent: true,
                symbol: "none",
                label: { show: false },
                lineStyle: { color: CHART_INK, width: 1, type: "solid" },
                data: brackets.flatMap(({ from, to, foot, y }) => [
                    [at(from, y), at(to, y)],
                    [at(from, foot), at(from, y)],
                    [at(to, foot), at(to, y)],
                ]),
            },
        },
    ];
}
