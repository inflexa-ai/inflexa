import { err, ok, type Result } from "neverthrow";

import { MAX_VIEW_NAMES, type ViewChart, type ViewSelectionRule } from "../contracts/view.js";
import { nullProtoRecord } from "../lib/null-proto.js";
import type { Cell, ChartRow, SeriesRows } from "./chart.js";
import { noGroupName, toNumber } from "./figures/common.js";
import { heatmapTrackConflict } from "./figures/heatmap.js";
import { shortText, type ViewFacts } from "./view-facts.js";
import { cellOf, chartColumns, type ViewTable } from "./view-rows.js";

const MAX_COUNT_ROWS = 200_000;

type CountRoles = {
    readonly value: "value" | "y";
    readonly first: string;
    readonly second?: string | undefined;
    readonly requiresSecond?: boolean;
};

function countRoles(chart: ViewChart): CountRoles | undefined {
    switch (chart.type) {
        case "pie":
            return chart.value === undefined ? { value: "value", first: chart.group } : undefined;
        case "heatmap":
            return chart.value === undefined ? { value: "value", first: chart.x, second: chart.y, requiresSecond: true } : undefined;
        case "stacked-bar":
        case "normalized-bar":
            return chart.y === undefined ? { value: "y", first: chart.x, second: chart.group, requiresSecond: true } : undefined;
        case "bar":
        case "lollipop":
            return chart.y === undefined ? { value: "y", first: chart.x, second: chart.group } : undefined;
        default:
            return undefined;
    }
}

type CountedMark = {
    readonly row: ChartRow;
    readonly places: number[];
};

type ChartCounts = {
    readonly rows: readonly ChartRow[];
    readonly places: readonly Uint32Array[];
    readonly columns: readonly string[];
    readonly value: CountRoles["value"];
    readonly column: string;
    readonly noGroup: string | undefined;
    readonly facts: NonNullable<ViewFacts["counted"]>;
};

export function countChartRows(chart: ViewChart, { columns }: ViewTable, shown: readonly number[]): Result<ChartCounts | undefined, string> {
    const roles = countRoles(chart);
    if (roles === undefined) return ok(undefined);
    if (shown.length > MAX_COUNT_ROWS) {
        return err("a count chart takes at most 200,000 rows after filters; add a filter; nothing was drawn");
    }
    const names = chartColumns(chart);
    const missing = names.find((name) => !columns.has(name));
    if (missing !== undefined) return err(`the file has no column "${shortText(missing, 80)}"; nothing was drawn`);

    let column = "Count";
    while (columns.has(column)) column += "+";
    const cell = (name: string | undefined, index: number): Cell | undefined => {
        const read = name === undefined ? undefined : columns.get(name);
        return read === undefined ? undefined : cellOf(read, index);
    };

    const { first, second } = roles;
    const label = chart.type === "lollipop" ? chart.label : undefined;
    const tracks = chart.type === "heatmap" ? (chart.tracks ?? []) : [];
    const marks: CountedMark[] = [];
    const byFirst = new Map<Cell, Map<Cell | undefined, CountedMark>>();
    const classes = new Set<string>();
    const unnamed: ChartRow[] = [];
    let used = 0;
    for (const [place, index] of shown.entries()) {
        const value = cell(first, index);
        const a = chart.type === "lollipop" ? (toNumber(value) ?? undefined) : value;
        const split = cell(second, index);
        const b = chart.type === "lollipop" && split !== undefined ? String(split).trim() || undefined : split;
        if (a === undefined || (roles.requiresSecond === true && b === undefined)) continue;
        used += 1;

        let bySecond = byFirst.get(a);
        if (bySecond === undefined) {
            bySecond = new Map();
            byFirst.set(a, bySecond);
        }
        let mark = bySecond.get(b);
        if (mark === undefined) {
            const row: ChartRow = nullProtoRecord();
            row[first] = a;
            if (second !== undefined) {
                if (b !== undefined) row[second] = b;
                if (chart.type === "lollipop") {
                    if (b === undefined) unnamed.push(row);
                    else classes.add(String(b));
                }
            }
            mark = { row, places: [] };
            bySecond.set(b, mark);
            marks.push(mark);
        }
        const name = cell(label, index);
        if (label !== undefined && name !== undefined && mark.row[label] === undefined) mark.row[label] = name;
        mark.places.push(place);

        for (const track of tracks) {
            const value = cell(track, index);
            if (value === undefined) continue;
            const previous = mark.row[track];
            if (previous !== undefined && previous !== value) {
                return err(heatmapTrackConflict(track, a, previous, value));
            }
            mark.row[track] = value;
        }
    }
    if (used === 0) {
        return err(
            chart.type === "lollipop"
                ? `the Position column "${shortText(first, 80)}" has no numeric value after filters; nothing was drawn`
                : "no row has the categories or position needed for the count; nothing was drawn",
        );
    }

    const noGroup = unnamed.length === 0 ? undefined : noGroupName([...classes]);
    if (second !== undefined && noGroup !== undefined) for (const row of unnamed) row[second] = noGroup;
    const rows = marks.map(({ row, places }) => {
        row[column] = places.length;
        return row;
    });
    return ok({
        rows,
        places: marks.map(({ places }) => Uint32Array.from(places)),
        columns: [...names, column],
        value: roles.value,
        column,
        noGroup,
        facts: { used, leftOut: shown.length - used },
    });
}

type CountMarkRule = Extract<ViewSelectionRule, { kind: "range" | "values" }>;

/**
 * Make the press rule from the original cells of a count mark. Places index the supplied table.
 * When the facts give a count, an absent rule leaves the mark without a press action.
 */
export function countMarkRuleOf(chart: ViewChart, { columns }: ViewTable, places: Uint32Array): CountMarkRule | undefined {
    const roles = countRoles(chart);
    const row = places.at(0);
    if (roles === undefined || row === undefined) return undefined;
    const { first, second } = roles;
    const category = columns.get(first);
    const color = second === undefined ? undefined : columns.get(second);
    if (category === undefined || (second !== undefined && color === undefined)) return undefined;
    const value = cellOf(category, row);
    if (value === undefined) return undefined;
    const split = color === undefined ? undefined : cellOf(color, row);
    const group = second === undefined ? undefined : { column: second, value: split === undefined ? null : String(split) };
    if (chart.type !== "lollipop") return { kind: "values", column: first, values: [String(value)], group };
    const positions = category.kind === "text" ? markTexts(category.values, places) : { names: [String(value)], missing: false };
    const colors = color?.kind === "text" ? markTexts(color.values, places) : { names: [], missing: false };
    if (positions === undefined || colors === undefined || (colors.missing && colors.names.length > 0)) return undefined;
    if (colors.names.length > 1) {
        if (second === undefined || positions.names.length !== 1) return undefined;
        return { kind: "values", column: second, values: colors.names, group: { column: first, value: String(value) } };
    }
    return typeof value === "number"
        ? { kind: "range", column: first, from: value, to: value, group }
        : { kind: "values", column: first, values: positions.names, group };
}

function markTexts(values: readonly (string | undefined)[], places: Uint32Array): { readonly names: string[]; readonly missing: boolean } | undefined {
    const names = new Set<string>();
    let missing = false;
    for (const place of places) {
        const name = values[place];
        if (name === undefined) missing = true;
        else names.add(name);
        if (names.size > MAX_VIEW_NAMES) return undefined;
    }
    return { names: [...names].sort(), missing };
}

const NO_PLACES = new Uint32Array();

export function countedMarkRows(rows: SeriesRows | undefined, places: readonly Uint32Array[]): SeriesRows | undefined {
    if (rows === undefined) return undefined;
    const source = (place: number): Uint32Array => places[place] ?? NO_PLACES;
    if (rows instanceof Uint32Array) return Array.from(rows, source);
    // Each count mark is one row of the derived table.
    return rows.map((mark) => source(mark[0] ?? -1));
}
