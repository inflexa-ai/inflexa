import { describe, expect, it } from "bun:test";

import { FileViewSchema } from "../../contracts/view.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { deriveView } from "../derive-view.js";
import { ViewFactsSchema } from "../view-facts.js";
import { viewTable, type ChartView, type ViewTable } from "../view-rows.js";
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

describe.each(CASES)("$type counts filtered rows", ({ type, roles, used, marks }) => {
    const chart = { type, ...roles };

    it("draws repeated rows and skips blank required cells", () => {
        const drawn = workbenchChart(viewOf(chart, FILTER), { table: OBSERVATIONS, trees: {} }, { widthPx: 700, heightPx: 450 })._unsafeUnwrap();
        expect(marksOf(drawn).sort((a, b) => (a.rows[0] ?? 0) - (b.rows[0] ?? 0))).toEqual([...marks]);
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
        "no row has the categories or position needed for the count; nothing was drawn",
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
    expect(deriveView(view, { table, trees: {} })._unsafeUnwrapErr()).toContain('The track column "condition" holds two values');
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
