import { describe, expect, it } from "bun:test";

import { FileViewSchema, MAX_VIEW_NAMES, VIEW_CHARTS, ViewSelectionRuleSchema } from "../../contracts/view.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { countMarkRuleOf } from "../count-chart-rows.js";
import { deriveView } from "../derive-view.js";
import { ViewFactsSchema } from "../view-facts.js";
import { shownRows, viewTable, type ChartView, type ViewTable } from "../view-rows.js";
import { workbenchChart, type WorkbenchChart } from "../workbench-chart.js";
import { optionAt, optionList, optionNumber, seriesOf } from "./options.js";

function viewOf(chart: object, members: object = {}): ChartView {
    const view = FileViewSchema.parse({ kind: "table", source: { path: "observations.csv" }, chart, ...members });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const FILTER = { filters: [{ kind: "text", column: "keep", test: "equals", value: "yes" }] };
const OBSERVATIONS = viewTable(
    ["category", "group", "position", "label", "keep"],
    [
        { category: "A", group: "X", position: 7, label: "filtered", keep: "no" },
        { category: "A", group: "X", position: 7, keep: "yes" },
        { category: "A", group: "X", position: 7, label: "first", keep: "yes" },
        { category: "A", group: "Y", position: 7, label: "Y", keep: "yes" },
        { category: "B", group: "X", position: 9, label: "B", keep: "yes" },
        { keep: "yes" },
        { category: "A", position: 7, label: "unnamed", keep: "yes" },
        { category: "A", group: "X", position: 7, label: "later", keep: "yes" },
    ],
    true,
);

type Mark = { readonly rows: readonly number[]; readonly value: number };
const GROUPS: readonly Mark[] = [
    { rows: [1, 2, 7], value: 3 },
    { rows: [3], value: 1 },
    { rows: [4], value: 1 },
];
const WITH_UNNAMED = [...GROUPS, { rows: [6], value: 1 }];
const CASES = [
    { type: "bar", roles: { x: "category", group: "group" }, used: 6, marks: WITH_UNNAMED },
    {
        type: "pie",
        roles: { group: "category" },
        used: 6,
        marks: [
            { rows: [1, 2, 3, 6, 7], value: 5 },
            { rows: [4], value: 1 },
        ],
    },
    { type: "stacked-bar", roles: { x: "category", group: "group" }, used: 5, marks: GROUPS },
    {
        type: "normalized-bar",
        roles: { x: "category", group: "group" },
        used: 5,
        marks: [
            { rows: [1, 2, 7], value: 0.75 },
            { rows: [3], value: 0.25 },
            { rows: [4], value: 1 },
        ],
    },
    { type: "heatmap", roles: { x: "category", y: "group" }, used: 5, marks: GROUPS },
    { type: "lollipop", roles: { x: "position", group: "group", label: "label" }, used: 6, marks: WITH_UNNAMED },
];

function marksOf(chart: WorkbenchChart): Mark[] {
    const series = seriesOf(chart.option);
    return chart.rows.flatMap((rows, index) => {
        if (rows === undefined) return [];
        if (rows instanceof Uint32Array) throw new Error("each count mark must give a row list");
        return rows.flatMap((places, item) => {
            if (places.length === 0) return [];
            const data = optionList(series[index]?.data)[item];
            const value = parseUnknownRecord(data)?.value ?? data;
            return [{ rows: [...places], value: optionNumber(Array.isArray(value) ? value.at(-1) : value) }];
        });
    });
}

const tableWithSize = (rowCount: number): ViewTable => {
    const values = Array<string>(rowCount).fill("A");
    return {
        rowCount,
        columns: new Map([
            ["category", { name: "category", kind: "text", values }],
            ["group", { name: "group", kind: "text", values }],
            ["label", { name: "label", kind: "text", values }],
            ["position", { name: "position", kind: "number", values: new Float64Array(rowCount).fill(7) }],
        ]),
    };
};

it("selects exactly the source rows of a counted stem with padded colors", () => {
    const table = viewTable(
        ["position", "color", "keep"],
        [
            { position: 7, color: "X", keep: "no" },
            { position: 7, color: "X", keep: "yes" },
            { position: 7, color: "X ", keep: "yes" },
            { position: 7, color: "Y", keep: "yes" },
            { position: 9, color: "X", keep: "yes" },
        ],
        true,
    );
    const chart = { type: "lollipop" as const, x: "position", group: "color" };
    const view = viewOf(chart, FILTER);
    const drawn = workbenchChart(view, { table, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
    const stem = marksOf(drawn).find(({ value }) => value === 2);
    if (stem === undefined) throw new Error("the counted stem must include the padded color");
    expect(stem.rows).toEqual([1, 2]);
    const rule = countMarkRuleOf(chart, table, Uint32Array.from(stem.rows));
    expect(rule).toEqual({ kind: "values", column: "color", values: ["X", "X "], group: { column: "position", value: "7" } });
    expect(rowsOfMark(view, table, stem.rows)).toEqual(stem.rows);
});

it("counts the numeric positions in a CSV column with a nonnumeric cell", () => {
    const table = viewTable(
        ["position", "color"],
        [
            { position: "7", color: "X" },
            { position: "-", color: "X" },
            { position: " 7", color: "X" },
            { position: "7", color: "Y" },
            { position: "9", color: "X" },
            { position: "9", color: "X " },
        ],
        false,
    );
    const view = viewOf({ type: "lollipop", x: "position", group: "color" });
    const result = workbenchChart(view, { table, trees: {} }, { widthPx: 700, heightPx: 450 });
    if (result.isErr()) throw new Error(result.error);
    const drawn = result.value;
    expect(drawn.facts.counted).toEqual({ used: 5, leftOut: 1 });
    const marks = marksOf(drawn).sort((a, b) => (a.rows[0] ?? 0) - (b.rows[0] ?? 0));
    expect(marks).toEqual([
        { rows: [0, 2], value: 2 },
        { rows: [3], value: 1 },
        { rows: [4, 5], value: 2 },
    ]);
    for (const { rows } of marks) expect(rowsOfMark(view, table, rows)).toEqual(rows);
});

it("offers a position area for a counted numeric column and none for a text column", () => {
    const chart = { type: "lollipop" as const, x: "position" };
    const numeric = viewTable(["position"], [{ position: 7 }, { position: 9 }, { position: 7 }], true);
    const mixed = viewTable(["position"], [{ position: "7" }, { position: "-" }, { position: "9" }], false);
    const areaOf = (table: ViewTable): "x" | undefined => {
        const column = table.columns.get(chart.x);
        if (column === undefined) throw new Error("the table must have the position column");
        return VIEW_CHARTS.lollipop.countArea(column.kind);
    };
    const area = areaOf(numeric);
    if (area === undefined) throw new Error("a numeric position column must have an area rule");
    const range = viewOf(chart, { filters: [{ kind: "range", column: chart[area], from: 7, to: 7 }] });
    const drawn = workbenchChart(viewOf(chart), { table: numeric, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
    const stem = marksOf(drawn).find(({ value }) => value === 2);
    if (stem === undefined) throw new Error("the chart must count each row at position 7");
    expect(shownRows(range, numeric)._unsafeUnwrap()).toEqual([...stem.rows]);
    expect(areaOf(mixed)).toBeUndefined();
});

it("names the Position column when no cell gives a numeric position", () => {
    const table = viewTable(["residue"], [{ residue: "-" }, { residue: "unmapped" }], false);
    const view = viewOf({ type: "lollipop", x: "residue" });
    expect(deriveView(view, { table, trees: {} })._unsafeUnwrapErr()).toBe(
        'the Position column "residue" has no numeric value after filters; nothing was drawn',
    );
});

it.each([
    [
        { position: "7", color: "X" },
        { position: " 7", color: "X " },
    ],
    [{ position: 7 }, { position: 7, color: " " }],
])("keeps the stem rows when one rule cannot name them exactly", (first, second) => {
    const table = viewTable(["position", "color"], [first, second], true);
    const chart = { type: "lollipop" as const, x: "position", group: "color" };
    const drawn = workbenchChart(viewOf(chart), { table, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
    const stem = marksOf(drawn).find(({ value }) => value === 2);
    if (stem === undefined) throw new Error("the chart must count each row of the stem");
    expect(stem.rows).toEqual([0, 1]);
    expect(countMarkRuleOf(chart, table, Uint32Array.from(stem.rows))).toBeUndefined();
});

it("keeps all stem rows when the original colors exceed the selection value limit", () => {
    const observations = Array.from({ length: MAX_VIEW_NAMES + 1 }, (_, spaces) => ({ position: 7, color: "X" + " ".repeat(spaces) }));
    const table = viewTable(["position", "color"], observations, true);
    const chart = { type: "lollipop" as const, x: "position", group: "color" };
    const drawn = workbenchChart(viewOf(chart), { table, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
    const full = marksOf(drawn).find(({ value }) => value === observations.length);
    if (full === undefined) throw new Error("the counted stem must include each observation");
    expect(full.rows).toEqual(observations.map((_, row) => row));
    const at = countMarkRuleOf(chart, table, Uint32Array.from(full.rows.slice(0, MAX_VIEW_NAMES)));
    expect(ViewSelectionRuleSchema.safeParse(at).success).toBe(true);
    expect(countMarkRuleOf(chart, table, Uint32Array.from(full.rows))).toBeUndefined();
});

function rowsOfMark(view: ChartView, table: ViewTable, places: readonly number[]): readonly number[] {
    const rule = ViewSelectionRuleSchema.parse(countMarkRuleOf(view.chart, table, Uint32Array.from(places)));
    if (rule.kind !== "range" && rule.kind !== "values") throw new Error("a count mark needs a range or values");
    const filter = rule.kind === "range" ? rule : { ...rule, kind: "set" };
    const selected = viewOf(view.chart, { filters: [...view.filters, filter] });
    return shownRows(selected, table)._unsafeUnwrap();
}

describe.each(CASES)("$type counts filtered rows", ({ type, roles, used, marks }) => {
    const chart = { type, ...roles };

    it("draws repeated rows and skips blank required cells", () => {
        const view = viewOf(chart, FILTER);
        const drawn = workbenchChart(view, { table: OBSERVATIONS, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
        const found = marksOf(drawn).sort((a, b) => (a.rows[0] ?? 0) - (b.rows[0] ?? 0));
        expect(found).toEqual([...marks]);
        for (const { rows } of found) expect(rowsOfMark(view, OBSERVATIONS, rows)).toEqual(rows);
        expect(ViewFactsSchema.parse(drawn.facts)).toMatchObject({ rows: { shown: 7 }, counted: { used, leftOut: 7 - used } });
    });

    it("draws at the row limit and refuses above it", () => {
        const view = viewOf(chart);
        const limit = 200_000;
        const table = tableWithSize(limit + 1);
        const at = deriveView(view, { table: { ...table, rowCount: limit }, trees: {} })._unsafeUnwrap();
        expect(at.facts.counted).toEqual({ used: limit, leftOut: 0 });
        const over = deriveView(view, { table, trees: {} })._unsafeUnwrapErr();
        expect(over).toBe("a count chart takes at most 200,000 rows after filters; add a filter; nothing was drawn");
    });
});

it("refuses a count chart when all required cells are blank", () => {
    const table = viewTable(["category"], [{ category: "" }], true);
    expect(deriveView(viewOf({ type: "pie", group: "category" }), { table, trees: {} })._unsafeUnwrapErr()).toBe(
        "no row has the categories needed for the count; nothing was drawn",
    );
});

it("names a count stem with its first nonempty label", () => {
    const view = viewOf({ type: "lollipop", x: "position", group: "group", label: "label" }, FILTER);
    const drawn = deriveView(view, { table: OBSERVATIONS, trees: {} })._unsafeUnwrap();
    const x = seriesOf(drawn.option).find(({ name }) => name === "X");
    expect(x?.data).toEqual([
        { name: "first", value: [7, 3] },
        { name: "B", value: [9, 1] },
    ]);
});

it("refuses conflicting annotations inside one counted heatmap cell", () => {
    const view = viewOf({ type: "heatmap", x: "column", y: "row", tracks: ["condition"] });
    const table = viewTable(
        ["column", "row", "condition"],
        [
            { column: "A", row: "B", condition: "control" },
            { column: "A", row: "B", condition: "treated" },
        ],
        true,
    );
    expect(deriveView(view, { table, trees: {} })._unsafeUnwrapErr()).toContain('The track column "condition" holds two values, "control" and "treated"');
});

it("uses the supplied Value column even when a count chart could draw", () => {
    const view = viewOf({ type: "pie", group: "category", value: "abundance" });
    const table = viewTable(["category", "abundance"], [{ category: "A", abundance: 7 }], true);
    const drawn = workbenchChart(view, { table, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
    expect(marksOf(drawn)).toEqual([{ rows: [0], value: 7 }]);
    expect(drawn.facts.counted).toBeUndefined();
});

it("a count bar refuses error limits without a Value column", () => {
    expect(() => viewOf({ type: "bar", x: "category", low: "low", high: "high" })).toThrow("need a Value column");
    const tests = { dataPath: "comparisons.csv", first: "a", second: "b", p: "p" };
    expect(() => viewOf({ type: "bar", x: "category", tests })).toThrow("need a Value column");
});

it("sorts horizontal count bars, hides a group, and draws whole count ticks", () => {
    const view = viewOf(
        { type: "bar", x: "category", group: "group", orientation: "horizontal" },
        {
            ...FILTER,
            table: { sort: [{ column: "category", descending: true }] },
            look: { hiddenGroups: ["Y"] },
        },
    );
    const drawn = deriveView(view, { table: OBSERVATIONS, trees: {} })._unsafeUnwrap();
    expect(optionAt(drawn.option, "xAxis").minInterval).toBe(1);
    expect(optionAt(drawn.option, "yAxis").data).toEqual(["B", "A"]);
    for (const [index, group] of drawn.seriesGroups.entries()) {
        if (group === "Y") expect(drawn.seriesRows[index]).toHaveLength(0);
    }
    expect(drawn.seriesGroups).toContain("Y");
});

it("labels the stem of any selected contributing row", () => {
    const view = viewOf(
        { type: "lollipop", x: "position", group: "group", label: "label" },
        {
            ...FILTER,
            labels: { points: [{ row: 7, name: "later" }] },
        },
    );
    const drawn = deriveView(view, { table: OBSERVATIONS, trees: {} })._unsafeUnwrap();
    expect(drawn.facts.names).toContain("later");
});

it("the live pie can draw more slices than the picture limit", () => {
    const table = viewTable(
        ["category"],
        Array.from({ length: 5_001 }, (_, index) => ({ category: `C${index}` })),
        true,
    );
    const drawn = workbenchChart(viewOf({ type: "pie", group: "category" }), { table, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
    expect(drawn.rows[0]).toHaveLength(5_001);
});
