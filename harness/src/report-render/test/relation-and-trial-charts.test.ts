/** The network, the chord diagram, the waterfall plot, the swimmer plot, and the beeswarm, from the view to the live chart. */

import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";

import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { registerChartParts } from "../chart-draw.js";
import { renderChartSvg } from "../chart-export.js";
import { deriveChart, type ChartRow } from "../chart.js";
import { deriveView } from "../derive-view.js";
import { CHART_PALETTE, chartPageSize, ECHARTS_THEME_NAME, MUTED_CHART_COLOR } from "../design.js";
import { viewTable, type ChartView } from "../view-rows.js";
import { workbenchChart, type WorkbenchChart } from "../workbench-chart.js";
import { hoverOf, optionArray, optionAt, optionOf, pointRows, seriesOf } from "./options.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;

function viewOf(chart: TableInput["chart"], more: Partial<TableInput> = {}): ChartView {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart, ...more });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const tablesOf = (rows: readonly ChartRow[]) => ({ table: viewTable([...new Set(rows.flatMap((row) => Object.keys(row)))], rows, true), trees: {} });
const chartOf = (view: ChartView, rows: readonly ChartRow[]): WorkbenchChart =>
    workbenchChart(view, tablesOf(rows), { widthPx: 600, heightPx: 400 })._unsafeUnwrap();
const reasonOf = (view: ChartView, rows: readonly ChartRow[]): string => deriveView(view, tablesOf(rows))._unsafeUnwrapErr();
const listsOf = (rows: WorkbenchChart["rows"][number] | WorkbenchChart["links"]): unknown =>
    rows instanceof Uint32Array ? [...rows] : rows?.map((list) => [...list]);

/** A first row that a filter removes, thus a place in the file differs from a place in the shown rows. */
const GONE = "gone";
const withoutGone = (column: string): Partial<TableInput> => ({ filters: [{ kind: "set", column, values: [GONE], exclude: true }] });

describe("a network", () => {
    const NETWORK = { type: "network", x: "a", y: "b", value: "score" } as const;
    const ROWS: readonly ChartRow[] = [
        { a: GONE, b: "TP53", score: 1 },
        { a: "TP53", b: "MDM2", score: 0.9 },
        { a: "ATM", b: "TP53", score: 0.5 },
        { a: "MDM2", b: "TP53", score: 0.7 },
        { a: "TP53", kind: "suppressor", genes: 40, nes: 2 },
        { a: "ATM", genes: 10 },
    ];

    it("scenario: The rows of a node and of an edge", () => {
        const chart = chartOf(viewOf(NETWORK, withoutGone("a")), ROWS);
        const [graph] = seriesOf(chart.option);

        expect(optionArray(graph ?? {}, "data").map(({ name }) => name)).toEqual(["TP53", "MDM2", "ATM"]);
        expect(listsOf(chart.rows[0])).toEqual([
            [1, 2, 3, 4],
            [1, 3],
            [2, 5],
        ]);
        // Both directions of one pair are one edge with the larger weight.
        expect(optionArray(graph ?? {}, "links").map(({ source, target, value }) => [source, target, value])).toEqual([
            [0, 1, 0.9],
            [2, 0, 0.5],
        ]);
        expect(listsOf(chart.links)).toEqual([[1, 3], [2]]);
        expect(optionArray(graph ?? {}, "links").every((link) => link.tooltip === undefined)).toBe(true);
    });

    it("gives an unweighted edge a name-only tooltip", () => {
        const { option } = chartOf(viewOf({ type: "network", x: "a", y: "b" }), ROWS);
        const [graph] = seriesOf(option);

        expect(optionArray(graph ?? {}, "links").every((link) => link.value === undefined)).toBe(true);
        const links = optionArray(graph ?? {}, "links");
        expect(links.length).toBeGreaterThan(0);
        expect(links.every((link) => JSON.stringify(link.tooltip) === JSON.stringify({ formatter: "{b}" }))).toBe(true);
        expect(links.every((link) => typeof link.name === "string" && link.name.includes(" > "))).toBe(true);
    });

    it("scenario: The colors of the nodes", () => {
        const { colors, option, facts } = chartOf(viewOf({ ...NETWORK, group: "kind" }), ROWS);

        expect(colors).toEqual(new Map([["suppressor", CHART_PALETTE[0]]]));
        expect(facts.groups).toEqual([{ name: "suppressor", rows: 1 }]);
        const nodes = optionArray(seriesOf(option)[0] ?? {}, "data");
        expect(nodes.find(({ name }) => name === "TP53")?.category).toBe(0);
        expect(nodes.find(({ name }) => name === "ATM")?.itemStyle).toEqual({ color: MUTED_CHART_COLOR });
    });

    it("a number colors the nodes, and a node with none stays gray in the drawn chart", () => {
        const { option } = chartOf(viewOf({ ...NETWORK, color: "nes", size: "genes" }), ROWS);
        registerChartParts(echarts);
        const drawn = echarts.init(null, ECHARTS_THEME_NAME, { renderer: "svg", ssr: true, width: 600, height: 400 });
        try {
            drawn.setOption(option);
            const colorOf = (dataIndex: number): unknown => drawn.getVisual({ seriesIndex: 0, dataIndex }, "color");
            const names = optionArray(seriesOf(option)[0] ?? {}, "data").map(({ name }) => name);

            expect(colorOf(names.indexOf("MDM2"))).toBe(MUTED_CHART_COLOR);
            expect(colorOf(names.indexOf("TP53"))).not.toBe(MUTED_CHART_COLOR);
        } finally {
            drawn.dispose();
        }
    });

    it("scenario: The same table gives the same places", () => {
        const placesOf = (): string[] =>
            optionArray(seriesOf(chartOf(viewOf(NETWORK), ROWS).option)[0] ?? {}, "data").map(({ x, y }) => JSON.stringify([x, y]));

        expect(placesOf()).toEqual(placesOf());
        expect(new Set(placesOf()).size).toBe(4);
    });

    it("scenario: Two names that differ in a space are two nodes", () => {
        const { option } = chartOf(viewOf({ type: "network", x: "a", y: "b" }), [
            { a: "T_cell", b: "T cell" },
            { a: "T cell ", b: "7" },
        ]);

        expect(optionArray(seriesOf(option)[0] ?? {}, "data").map(({ name }) => name)).toEqual(["T_cell", "T cell", "T cell ", "7"]);
    });

    it.each<[string, TableInput["chart"], readonly ChartRow[], string]>([
        ["an edge to itself", NETWORK, [{ a: "TP53", b: "TP53", score: 1 }], 'The node "TP53" has an edge to itself'],
        ["an edge with no weight", NETWORK, [{ a: "TP53", b: "ATM", score: "high" }], 'The edge from "TP53" to "ATM" has no weight'],
        ["two rows of one node", { type: "network", x: "a", y: "b" }, [{ a: "A", b: "B" }, { a: "A" }, { a: "A" }], 'The node "A" has two rows'],
        ["a look with no row of a node", { type: "network", x: "a", y: "b", size: "n" }, [{ a: "A", b: "B", n: 3 }], "no row is a node"],
        ["too many nodes", { type: "network", x: "a", y: "b" }, Array.from({ length: 151 }, (_, i) => ({ a: `a${i}`, b: `b${i}` })), "302 nodes"],
    ])("refuses %s", (_name, chart, rows, reason) => {
        expect(reasonOf(viewOf(chart), rows)).toContain(reason);
    });

    it("scenario: The color of a group has the name of its cell, and one text in the legend has one color", () => {
        const rows = [{ a: "N0", b: "N1" }, ...["T_cell", "T cell", "B_cell"].map((kind, at) => ({ a: `N${String(at)}`, kind }))];
        const { colors } = chartOf(viewOf({ type: "network", x: "a", y: "b", group: "kind" }), rows);

        expect([...colors]).toEqual([
            ["T_cell", CHART_PALETTE[0]],
            ["T cell", CHART_PALETTE[0]],
            ["B_cell", CHART_PALETTE[1]],
        ]);
    });

    it("draws the most nodes that it takes", () => {
        const rows = Array.from({ length: 150 }, (_, i) => ({ a: `a${i}`, b: `b${i}` }));

        expect(optionArray(seriesOf(chartOf(viewOf({ type: "network", x: "a", y: "b" }), rows).option)[0] ?? {}, "data")).toHaveLength(300);
    });
});

describe("a chord diagram", () => {
    const CHORD = { type: "chord", x: "from", y: "to", value: "strength" } as const;
    const ROWS: readonly ChartRow[] = [
        { from: GONE, to: "B", strength: 9 },
        { from: "T", to: "B", strength: 2 },
        { from: "B", to: "T", strength: 1 },
        { from: "T", to: "B", strength: 3 },
        { from: "NK", to: "NK", strength: 4 },
        { from: "DC", to: "T", strength: 0 },
        { from: "T", to: "B", strength: 0 },
    ];

    it("scenario: The rows of one pair add up", () => {
        const chart = chartOf(viewOf(CHORD, withoutGone("from")), ROWS);
        const [series] = seriesOf(chart.option);

        expect(optionArray(series ?? {}, "links").map(({ source, target, value }) => [source, target, value])).toEqual([
            [0, 1, 5],
            [1, 0, 1],
            [2, 2, 4],
        ]);
        expect(listsOf(chart.links)).toEqual([[1, 3, 6], [2], [4]]);
        // A row of 0 names its sector, and it is a part of the sum of its ribbon.
        expect(listsOf(chart.rows[0])).toEqual([[1, 2, 3, 5, 6], [1, 2, 3, 6], [4]]);
        expect(chart.colors).toEqual(new Map(["T", "B", "NK"].map((name, at) => [name, CHART_PALETTE[at] ?? ""])));
    });

    it("refuses sizes whose shown sum is no finite number", () => {
        // A quarter of the largest number becomes larger at 12 digits, and the runtime adds each flow to its two sectors.
        const rows = ["T", "B"].map((from) => ({ from, to: from === "T" ? "B" : "T", strength: Number.MAX_VALUE / 4 }));

        expect(reasonOf(viewOf(CHORD), rows)).toContain("too large to add up");
    });

    it("scenario: A flow with no size counts its rows", () => {
        const { option } = chartOf(viewOf({ type: "chord", x: "from", y: "to" }, withoutGone("from")), ROWS);

        expect(optionArray(seriesOf(option)[0] ?? {}, "links").map(({ value }) => value)).toEqual([3, 1, 1, 1]);
    });

    it.each<[string, readonly ChartRow[], string]>([
        ["a flow with no target", [{ from: "T", strength: 1 }], 'from "T" names no target'],
        ["a negative size", [{ from: "T", to: "B", strength: -1 }], 'The flow from "T" to "B" has no size of 0 or more'],
        [
            "a sum past the largest number",
            [
                { from: "T", to: "B", strength: 1e308 },
                { from: "B", to: "T", strength: 1e308 },
            ],
            "too large to add up",
        ],
        ["only sizes of 0", [{ from: "T", to: "B", strength: 0 }], "no flow with a size over 0"],
        ["too many sectors", Array.from({ length: 51 }, (_, i) => ({ from: `s${i}`, to: "s0", strength: 1 })), "51 sectors"],
    ])("refuses %s", (_name, rows, reason) => {
        const columns = rows.map((row) => ({ to: "", ...row }));
        expect(reasonOf(viewOf(CHORD), columns)).toContain(reason);
    });
});

describe("a waterfall plot", () => {
    const WATERFALL = { type: "waterfall", x: "patient", y: "change", group: "response" } as const;
    const ROWS: readonly ChartRow[] = [
        { patient: GONE, change: 100, response: "PD" },
        { patient: "P1", change: -40, response: "PR" },
        { patient: "P2", change: 35, response: "PD" },
        { patient: "P3", response: "PD" },
        { patient: "P4", change: -80, response: "PR" },
        { patient: "P5", change: 5 },
    ];

    it("scenario: The bars go from the largest increase to the largest decrease", () => {
        const chart = chartOf(viewOf(WATERFALL, withoutGone("patient")), ROWS);

        expect(optionAt(chart.option, "xAxis").data).toEqual(["P2", "P5", "P1", "P4"]);
        expect(seriesOf(chart.option).map(({ name, data }, at) => [name, data, listsOf(chart.rows[at])])).toEqual([
            [
                "PR",
                [
                    [2, -40],
                    [3, -80],
                ],
                [[1], [4]],
            ],
            ["PD", [[0, 35]], [[2]]],
            ["No group", [[1, 5]], [[5]]],
        ]);
        expect([...chart.colors]).toEqual([
            ["PR", CHART_PALETTE[0]],
            ["PD", CHART_PALETTE[1]],
            ["No group", MUTED_CHART_COLOR],
        ]);
    });

    it("scenario: The settings of a waterfall plot", () => {
        const guidesOf = (look: TableInput["look"]) => {
            const { option, facts } = chartOf(viewOf(WATERFALL, { look, axes: { y: { min: -100 } } }), ROWS);
            expect(facts.leftOut).toEqual([]);
            expect(option.yAxis).toMatchObject({ min: -100 });
            return seriesOf(option).flatMap(({ markLine }) =>
                markLine === undefined ? [] : optionArray(optionOf(markLine), "data").map(({ yAxis }) => yAxis),
            );
        };

        // The lines stay when the group of the first bars is hidden.
        expect(guidesOf({ hiddenGroups: ["PD"] })).toEqual([20, -30]);
        expect(guidesOf({ hideGuides: true })).toEqual([]);
    });

    it("scenario: A line keeps its place when a person hides the bars past it", () => {
        const rows = [...ROWS, { patient: "P6", change: 40, response: "CR" }];
        const drawn = deriveView(viewOf(WATERFALL, { ...withoutGone("patient"), look: { hiddenGroups: ["PD", "CR"] } }), tablesOf(rows))._unsafeUnwrap();
        const svg = renderChartSvg(echarts, drawn.option, chartPageSize(drawn.bodyPx))._unsafeUnwrap();

        expect(svg).toContain("+20%");
        expect(svg).toContain("−30%");
    });

    it("refuses two rows of one patient, also when one has no number", () => {
        expect(reasonOf(viewOf(WATERFALL), [...ROWS, { patient: "P3", change: 1 }])).toContain('The patient "P3" has two rows');
        expect(reasonOf(viewOf(WATERFALL), [...ROWS, { patient: "P1", change: 1 }])).toContain('The patient "P1" has two rows');
    });
});

describe("a swimmer plot", () => {
    const SWIMMER = { type: "swimmer", y: "patient", low: "start", high: "end", group: "kind", censor: "ongoing" } as const;
    const ROWS: readonly ChartRow[] = [
        { patient: GONE, start: 0, end: 1, kind: "Drug" },
        { patient: "P1", start: 0, end: 6, kind: "Drug", ongoing: 1 },
        { patient: "P1", start: 2, kind: "Response" },
        { patient: "P2", start: 0, end: 3, kind: "Drug", ongoing: 0 },
        { patient: "P2", start: 3, kind: "Death" },
    ];

    it("scenario: Periods and events find their rows", () => {
        const chart = chartOf(viewOf(SWIMMER, withoutGone("patient")), ROWS);

        expect(optionAt(chart.option, "yAxis").data).toEqual(["P1", "P2"]);
        expect(seriesOf(chart.option).map(({ type, name }) => [type, name])).toEqual([
            ["custom", "Drug"],
            ["scatter", "Response"],
            ["scatter", "Death"],
        ]);
        expect(seriesOf(chart.option)[0]?.data).toEqual([
            [0, 6, 0, 1],
            [0, 3, 1, 0],
        ]);
        expect(chart.rows.map(pointRows)).toEqual([[1, 3], [2], [4]]);
        expect([...chart.colors.keys()]).toEqual(["Drug", "Response", "Death"]);
    });

    it("scenario: The arrow of one patient stays in the picture", () => {
        const drawn = deriveView(viewOf(SWIMMER), tablesOf([{ patient: "P1", start: 0, end: 10, kind: "Drug", ongoing: 1 }]))._unsafeUnwrap();
        const page = chartPageSize(drawn.bodyPx);
        const svg = renderChartSvg(echarts, drawn.option, page)._unsafeUnwrap();
        const corners = (svg.split('<polygon points="')[1]?.split('"')[0] ?? "").split(" ").map(Number);
        const across = corners.filter((_, at) => at % 2 === 0);

        // The end of the axis is the end of the bar, thus only the arrow goes past it.
        expect(across.map((x) => x - (across[1] ?? 0))).toEqual([-510, 0, 9, 0, -510]);
        expect(Math.max(...across)).toBeLessThan(page.widthPx);
    });

    it.each<[string, ChartRow, string]>([
        ["a period that ends before its start", { patient: "P1", start: 5, end: 2 }, 'A period of the patient "P1" starts at 5'],
        ["a row with no start", { patient: "P1", end: 2 }, 'the patient "P1" holds no number in the "start" column'],
        ["an end that is no number", { patient: "P1", start: 0, end: "later" }, 'its end "later" is no later number'],
    ])("refuses %s", (_name, row, reason) => {
        expect(reasonOf(viewOf({ type: "swimmer", y: "patient", low: "start", high: "end" }), [row, { patient: "P2", start: 0, end: "1" }])).toContain(reason);
    });
});

describe("a beeswarm", () => {
    const SHAP = { type: "beeswarm", x: "shap", y: "feature" } as const;
    const ROWS: readonly ChartRow[] = [
        { feature: GONE, shap: 9, value: 1, arm: "A" },
        ...Array.from({ length: 5 }, () => ({ feature: "age", shap: 0.5, value: 0.2, arm: "A" })),
        { feature: "age", shap: -1, arm: "B" },
        { feature: "bmi", shap: 0.1, value: 0.9 },
    ];

    it("scenario: The points of one value stand beside each other in their lane", () => {
        const chart = chartOf(viewOf(SHAP, withoutGone("feature")), ROWS);
        const [points] = seriesOf(chart.option);
        const flat = points?.data instanceof Float64Array ? points.data : new Float64Array();

        expect(pointRows(chart.rows[0])).toEqual([1, 2, 3, 4, 5, 6, 7]);
        const places = [...flat].filter((_, at) => at % 2 === 1);
        expect(new Set(places.slice(0, 5)).size).toBe(5);
        for (const place of places.slice(0, 6)) expect(Math.abs(place)).toBeLessThan(0.5);
        expect(places[6]).toBe(1);
    });

    it("scenario: A point with no color value stays", () => {
        const chart = chartOf(viewOf({ ...SHAP, color: "value" }, withoutGone("feature")), ROWS);

        expect(seriesOf(chart.option).map(({ name }) => name)).toEqual(["No value", "shap"]);
        expect(chart.rows.map(pointRows)).toEqual([[6], [1, 2, 3, 4, 5, 7]]);
        expect(optionArray(chart.option, "visualMap")[0]).toMatchObject({ dimension: 2, seriesIndex: 1, min: 0.2, max: 0.9 });
    });

    it("scenario: The settings of a beeswarm", () => {
        const view = viewOf({ ...SHAP, group: "arm" }, { ...withoutGone("feature"), look: { hiddenGroups: ["A"], pointSize: 4 }, axes: { x: { max: 2 } } });
        const chart = chartOf(view, ROWS);

        expect(chart.rows.map(pointRows)).toEqual([[], [6], [7]]);
        expect(seriesOf(chart.option)[1]?.symbolSize).toBe(8);
        expect(chart.option.xAxis).toMatchObject({ max: 2 });
        expect(chart.facts.leftOut).toEqual([]);
        // The lanes have no limits, thus the limit of the values draws and the other one is left out.
        const both = chartOf({ ...view, axes: { ...view.axes, y: { min: null, max: 3, log: false } } }, ROWS);
        expect(both.option.xAxis).toMatchObject({ max: 2 });
        expect(both.facts.leftOut).toEqual(["axes"]);
        expect([...chart.colors]).toEqual([
            ["A", CHART_PALETTE[0]],
            ["B", CHART_PALETTE[1]],
            ["No group", MUTED_CHART_COLOR],
        ]);
    });

    it("refuses a table with no number", () => {
        expect(reasonOf(viewOf(SHAP), [{ feature: "age", shap: "high" }])).toContain('No row holds a number in the "shap" column');
    });
});

describe("the hover of a report", () => {
    const hoversOf = (chart: TableInput["chart"], rows: readonly ChartRow[], dataType?: "edge"): string[][] => {
        const { option } = deriveView(viewOf(chart), tablesOf(rows))._unsafeUnwrap();
        return seriesOf(option).map((_series, at) => hoverOf(option, at, dataType));
    };
    const PATIENTS: readonly ChartRow[] = [
        { id: "S1", feature: "age", shap: -0.6, value: 0.98 },
        { id: "S2", feature: "bmi", shap: 0.4 },
    ];

    it("scenario: The hover of a beeswarm names the value, and not the place in the lane", () => {
        expect(hoversOf({ type: "beeswarm", x: "shap", y: "feature" }, PATIENTS)).toEqual([["shap", "-0.6"]]);
    });

    it("scenario: The hover of a colored beeswarm names both numbers", () => {
        expect(hoversOf({ type: "beeswarm", x: "shap", y: "feature", color: "value", label: "id" }, PATIENTS)).toEqual([
            ["No value", "S2 0.4"],
            ["shap", "S1", "shap -0.6", "value 0.98"],
        ]);
    });

    it.each(["hasOwnProperty", "constructor"])("a column with the name %s of a method of the runtime draws", (column) => {
        const rows = [{ id: "S1", feature: "age", [column]: -0.6, value: 0.98 }];

        expect(hoversOf({ type: "beeswarm", x: column, y: "feature", color: "value" }, rows)[0]).toContain(`${column} -0.6`);
        expect(hoversOf({ type: "beeswarm", x: "value", y: "feature", color: column }, rows)[0]).toContain(`${column} -0.6`);
    });

    it("scenario: The hover of a period names its start and its end", () => {
        expect(hoversOf({ type: "swimmer", y: "id", low: "from", high: "to" }, [{ id: "P2", from: 3, to: 15 }])[0]?.slice(1)).toEqual([
            "P2",
            "Start 3",
            "End 15",
        ]);
    });

    it("scenario: The hover of a node or a sector with no number is its name", () => {
        const rows: readonly ChartRow[] = [
            { a: "TP53", b: "ATM" },
            { a: "TP53", n: 2 },
        ];
        const itemsOf = (chart: TableInput["chart"], cells: readonly ChartRow[]) =>
            optionArray(seriesOf(chartOf(viewOf(chart), cells).option)[0] ?? {}, "data").map(({ name, tooltip }) => [name, tooltip]);

        expect(itemsOf({ type: "network", x: "a", y: "b", color: "n" }, rows)).toEqual([
            ["TP53", undefined],
            ["ATM", { formatter: "{b}" }],
        ]);
        expect(itemsOf({ type: "chord", x: "a", y: "b" }, rows.slice(0, 1))).toEqual([
            ["TP53", { formatter: "{b}" }],
            ["ATM", { formatter: "{b}" }],
        ]);
    });

    it("scenario: A sum of parts shows no rounding error", () => {
        const rows = [0.1, 0.2].map((n) => ({ a: "B cell", b: "T cell", n }));

        expect(hoversOf({ type: "chord", x: "a", y: "b", value: "n" }, rows, "edge")).toEqual([["B cell > T cell 0.3"]]);
    });
});

describe("the text and the groups of a table", () => {
    it.each<[string, TableInput["chart"]]>([
        ["{c}&lt;b&gt;&amp;", { type: "network", x: "a", y: "b" }],
        ["{\u2060c}&lt;b&gt;&amp;", { type: "chord", x: "a", y: "b" }],
    ])("a picture writes the name %s as plain text", (text, chart) => {
        const drawn = deriveView(viewOf(chart), tablesOf([{ a: "{c}<b>&", b: "x\u0001y" }]))._unsafeUnwrap();
        const svg = renderChartSvg(echarts, drawn.option, chartPageSize(drawn.bodyPx))._unsafeUnwrap();

        expect(svg).toContain(`>${text}</text>`);
        expect(svg).toContain(">x\uFFFDy</text>");
        expect(svg).not.toContain("\u0001");
    });

    it("a column with the name of a member of each object gives no name in a report", () => {
        const block = { kind: "chart", id: "c", binding: { kind: "artifact-table", path: "x.csv", hash: "sha256:aa" }, chartType: "network" } as const;
        const drawn = deriveChart({ ...block, encoding: { x: "a", y: "constructor" } }, [{ a: "A" }, { a: "B" }], ["a", "constructor"])._unsafeUnwrap();

        expect(optionArray(seriesOf(drawn.option)[0] ?? {}, "links")).toEqual([]);
    });

    it.each<TableInput["chart"] & object>([
        { type: "network", x: "id", y: "none", group: "kind" },
        { type: "waterfall", x: "id", y: "n", group: "kind" },
        { type: "swimmer", y: "id", low: "n", high: "none", group: "kind" },
        { type: "beeswarm", x: "n", y: "lane", group: "kind" },
    ])("a $type with a group for each row gives a reason", (chart) => {
        const rows = Array.from({ length: 51 }, (_, at) => ({ id: `P${String(at)}`, none: "", n: at, lane: "one", kind: `K${String(at)}` }));

        expect(reasonOf(viewOf(chart), rows)).toContain("51 classes");
    });
});
