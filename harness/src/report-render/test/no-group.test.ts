/** The rows with no category (report-render spec, "The rows with no category have a name"). */

import { beforeAll, describe, expect, it } from "bun:test";

import { ViewSchema } from "../../contracts/view.js";
import { loadChartRuntime, renderChartSvg, type ChartRuntime } from "../chart-export.js";
import { deriveChart, deriveChartOption, type ChartRow, type EchartOption } from "../chart.js";
import { CHART_EXPORT_SIZES } from "../design.js";
import { chartRows, viewTable, type ViewColumn } from "../view-rows.js";
import { workbenchChart } from "../workbench-chart.js";
import { optionList, optionOf, seriesOf } from "./options.js";

const ROWS: readonly ChartRow[] = [
    { arm: "A", batch: "b1", value: 1 },
    { arm: "A", value: 2 },
    { arm: "B", batch: "b1", value: 3 },
    { arm: "B", value: 4 },
    { batch: "b1", value: 5 },
    { value: 6 },
];
const ONE_BATCH = ROWS.filter(({ batch }) => batch !== undefined);
const COLUMNS = ["arm", "batch", "value"];
const BY_ARM = { x: "arm", y: "value" };
const BY_BATCH = { ...BY_ARM, group: "batch" };

let echarts: ChartRuntime;
beforeAll(async () => {
    echarts = await loadChartRuntime();
});

const textsOf = (option: EchartOption): string[] =>
    renderChartSvg(echarts, option, CHART_EXPORT_SIZES.single)
        ._unsafeUnwrap()
        .split("</text>")
        .slice(0, -1)
        .map((part) => part.slice(part.lastIndexOf(">") + 1));

function reportOf(drawn: object, rows: readonly ChartRow[]): EchartOption {
    const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
    return deriveChartOption({ kind: "chart", id: "figure", binding, ...drawn }, rows, COLUMNS)._unsafeUnwrap();
}

function refusalOf(drawn: object, rows: readonly ChartRow[]): string {
    const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
    return deriveChartOption({ kind: "chart", id: "figure", binding, ...drawn }, rows, COLUMNS)._unsafeUnwrapErr().detail;
}

/** The categories of the x axis. A chart of groups has a hidden axis after it. */
const categoriesOf = ({ xAxis }: EchartOption): unknown => optionOf(Array.isArray(xAxis) ? xAxis[0] : xAxis).data;

const membersOf = (value: unknown): EchartOption[] => optionList(value).map((entry) => optionOf(entry));

describe("the rows with no category", () => {
    it.each([
        ["bar", BY_ARM, ONE_BATCH, 1],
        ["bar", BY_BATCH, ROWS, 1],
        ["stacked-bar", BY_BATCH, ROWS, 2],
        ["normalized-bar", BY_BATCH, ROWS, 2],
        ["line", BY_ARM, ONE_BATCH, 1],
        ["scatter", BY_ARM, ROWS, 1],
        ["box", BY_ARM, ROWS, 1],
        ["box", BY_BATCH, ROWS, 1],
        ["violin", BY_ARM, ROWS, 1],
        ["radar", BY_BATCH, ROWS, 2],
        ["pie", { group: "arm", value: "value" }, ONE_BATCH, 1],
        ["heatmap", { x: "arm", y: "batch", value: "value" }, ROWS, 2],
    ] as const)("have the name No group on a %s with %j", (chartType, encoding, rows, count) => {
        const texts = textsOf(reportOf({ chartType, encoding }, rows));

        expect(texts.filter((text) => text.includes("undefined"))).toEqual([]);
        expect(texts.filter((text) => text === "No group")).toHaveLength(count);
    });

    it("have the same name on an ordered axis, and no category on a composition, which draws no such row", () => {
        const ordered = reportOf({ chartType: "scatter", encoding: { x: { column: "arm", orderBy: "value", order: "desc" }, y: "value" } }, ONE_BATCH);
        const composed = reportOf({ composition: { series: [{ form: "scatter", encoding: BY_ARM }] } }, ONE_BATCH);

        expect(categoriesOf(ordered)).toEqual(["B", "A", "No group"]);
        expect(categoriesOf(composed)).toEqual(["A", "B"]);
        expect([ordered, composed].flatMap(textsOf).filter((text) => text.includes("undefined"))).toEqual([]);
    });

    it("keep a place of their own beside a category with the same name", () => {
        const rows: ChartRow[] = [{ arm: "No group", value: 1 }, { value: 2 }];

        expect(reportOf({ chartType: "bar", encoding: BY_ARM }, rows)).toMatchObject({
            xAxis: { data: ["No group", "No group (empty)"] },
            series: [{ data: [{ value: ["No group", 1] }, { value: ["No group (empty)", 2] }] }],
        });
        const heatmap = reportOf({ chartType: "heatmap", encoding: { x: "arm", y: "value", value: "value" } }, rows);
        expect(categoriesOf(heatmap)).toEqual(["No group", "No group (empty)"]);
    });

    it("keep a name of their own when the legend shows a category with the same text", () => {
        const rows: ChartRow[] = [
            { arm: "A", batch: "No_group", value: 1 },
            { arm: "A", batch: "No group (empty)", value: 1 },
            { arm: "A", value: 2 },
        ];

        expect(seriesOf(reportOf({ chartType: "stacked-bar", encoding: BY_BATCH }, rows)).map(({ name }) => name)).toEqual([
            "No group",
            "No group (empty)",
            "No group (empty) (empty)",
        ]);
    });

    it.each([
        ["bar", { ...BY_ARM, x: "none" }],
        ["scatter", { ...BY_ARM, x: "none" }],
        ["stacked-bar", { ...BY_BATCH, group: "none" }],
        ["pie", { group: "none", value: "value" }],
    ])("do not stand for a column that the table lacks, on a %s", (chartType, encoding) => {
        expect(refusalOf({ chartType, encoding }, ONE_BATCH)).toContain('"none" is absent from every row');
    });

    it("have their name on the strip and on each figure that draws a category", () => {
        const matrix: ChartRow[] = [
            { arm: "A", batch: "b1", value: 1, track: "t1" },
            { batch: "b1", value: 2 },
        ];
        const heatmap = reportOf({ chartType: "heatmap", encoding: { x: "arm", y: "batch", value: "value", tracks: ["track"] } }, matrix);
        const genes: ChartRow[] = [
            { arm: "s1", batch: "g1", value: "missense" },
            { arm: "s1", value: "missense" },
        ];
        const oncoprint = reportOf({ chartType: "oncoprint", encoding: { x: "arm", y: "batch", value: "value" } }, genes);
        const dots = reportOf({ chartType: "dotplot", encoding: { x: "value", y: "arm", size: "value" } }, ONE_BATCH);

        expect([heatmap, oncoprint, dots].map((option) => textsOf(option).filter((text) => text.includes("undefined")))).toEqual([[], [], []]);
        expect(textsOf(oncoprint)).toContain("No group");
        expect(textsOf(dots)).not.toContain("No group");
        expect(membersOf(heatmap.xAxis).map(({ data }) => data)).toEqual([
            ["A", "No group"],
            ["A", "No group"],
        ]);
    });

    it("have room for their name beside the matrix of a heatmap", () => {
        const leftOf = (batch: string): unknown => {
            const rows: ChartRow[] = [
                { arm: "A", batch, value: 1, track: "t1" },
                { arm: "A", value: 2, track: "t1" },
            ];
            const option = reportOf({ chartType: "heatmap", encoding: { x: "arm", y: "batch", value: "value", tracks: ["track"] } }, rows);
            return membersOf(option.grid)[0]?.left;
        };

        expect(leftOf("No group")).toBe(leftOf("No group (empty)"));
    });

    it("stay apart from a sample with the name undefined on an oncoprint", () => {
        const rows: ChartRow[] = [
            { arm: "s1", batch: "g1", value: "missense" },
            { arm: "undefined", batch: "g1", value: "splice" },
            { batch: "g1", value: "nonsense" },
        ];
        const option = reportOf({ chartType: "oncoprint", encoding: { x: "arm", y: "batch", value: "value" } }, rows);

        const names = ["s1", "undefined", "No group"];
        expect(membersOf(option.xAxis).flatMap(({ data }) => (data === undefined ? [] : [data]))).toEqual([names, names]);
        const [matrix] = seriesOf(option);
        expect(matrix?.data).toMatchObject([{ name: "g1, s1: missense" }, { name: "g1, undefined: splice" }, { name: "g1, No group: nonsense" }]);
        expect(textsOf(option)).toContain("100%");
    });

    it("keep their group null on a chart with a transform, also in a column with the name of a member of each object", () => {
        const table = viewTable(
            ["arm", "constructor", "value"],
            [
                { arm: "A", constructor: "b1", value: 1 },
                { arm: "B", value: 10 },
            ],
            true,
        );
        const encoding = { x: "arm", y: { column: "value", transform: "log10" }, group: "constructor" } as const;
        const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;

        const derived = deriveChart({ kind: "chart", id: "figure", binding, chartType: "bar", encoding }, chartRows(table, [0, 1]))._unsafeUnwrap();

        expect(derived.statedGroups).toEqual(["b1", null]);
        expect(seriesOf(derived.option).map(({ name }) => name)).toStrictEqual(["b1", undefined]);
    });

    it("leave the group of a bar chart with groups side by side null", () => {
        const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
        const derived = deriveChart({ kind: "chart", id: "figure", binding, chartType: "bar", encoding: BY_BATCH }, ROWS, COLUMNS)._unsafeUnwrap();

        expect(derived.statedGroups).toEqual(["b1", null]);
    });

    it.each(["bar", "line", "scatter", "box"] as const)("name only the axis of a %s whose group column is its category column", (chartType) => {
        const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
        const encoding = { ...BY_ARM, group: "arm" };
        const { option, statedGroups } = deriveChart({ kind: "chart", id: "figure", binding, chartType, encoding }, ONE_BATCH, COLUMNS)._unsafeUnwrap();

        expect(categoriesOf(option)).toEqual(["A", "B", "No group"]);
        expect(new Set(statedGroups)).toEqual(new Set(["A", "B", null]));
        expect(seriesOf(option).map(({ name }) => name)).not.toContain("No group");
    });

    it("keep their name in the legend of a violin whose group column is its category column", () => {
        const option = reportOf({ chartType: "violin", encoding: { ...BY_ARM, group: "arm" } }, ONE_BATCH);

        expect(new Set(seriesOf(option).map(({ name }) => name))).toEqual(new Set(["A", "B", "No group"]));
    });

    it("take no part in the order of the categories, thus their order cells refuse no chart", () => {
        const rows: ChartRow[] = [{ arm: "A", value: 1, rank: 2 }, { arm: "B", value: 1, rank: 1 }, { value: 1, rank: 1 }, { value: 2 }];
        const encoding = { x: { column: "arm", orderBy: "rank", order: "asc" }, y: "value" };

        const upright = reportOf({ chartType: "scatter", encoding: { x: "value", y: encoding.x } }, rows);
        expect(optionOf(upright.yAxis).data).toEqual(["No group", "B", "A"]);
        for (const chartType of ["line", "scatter"]) expect(categoriesOf(reportOf({ chartType, encoding }, rows))).toEqual(["No group", "B", "A"]);
        expect(categoriesOf(reportOf({ chartType: "box", encoding }, rows))).toEqual(["No group", "B", "A"]);
    });

    it("have their name in a column with the name of a member of each object", () => {
        for (const column of ["constructor", "toString", "__proto__"]) {
            const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart: { type: "bar", x: column, y: "value" } });
            if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
            const names = { name: column, kind: "text", values: ["A", undefined] } as const;
            const values = { name: "value", kind: "number", values: Float64Array.of(1, 5) } as const;
            const table = {
                rowCount: 2,
                columns: new Map<string, ViewColumn>([
                    [column, names],
                    ["value", values],
                ]),
            };

            const { option } = workbenchChart({ ...view, chart: view.chart }, { table, trees: {} }, { widthPx: 600, heightPx: 400 })._unsafeUnwrap();

            expect(categoriesOf(option)).toEqual(["A", "No group"]);
        }
    });

    it("have a bar at their name in the chart of an app", () => {
        const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart: { type: "bar", ...BY_ARM } });
        if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
        const tables = { table: viewTable(COLUMNS, ROWS, true), trees: {} };

        const { option } = workbenchChart({ ...view, chart: view.chart }, tables, { widthPx: 600, heightPx: 400 })._unsafeUnwrap();

        expect(categoriesOf(option)).toEqual(["A", "B", "No group"]);
        expect(seriesOf(option)[0]?.data).toEqual([
            ["A", 1.5],
            ["B", 3.5],
            ["No group", 5.5],
        ]);
    });

    it("keeps ungrouped rows in an overlaid histogram and drops empty color cells in a report scatter", () => {
        const hist = reportOf({ chartType: "histogram", encoding: { x: "value", group: "batch" } }, [
            { value: 1, batch: "b1" },
            { value: 2, batch: "b1" },
            { value: 1.5 },
        ]);
        const histSeries = seriesOf(hist);
        expect(histSeries).toHaveLength(2);
        expect(histSeries[1]?.name).toBeUndefined();
        expect(histSeries[1]?.barGap).toBe("-100%");
        expect(histSeries[1]?.data).toEqual([
            [1.1666666666666665, 0],
            [1.5, 1],
            [1.8333333333333333, 0],
        ]);

        const scatter = reportOf({ chartType: "scatter", encoding: { x: "value", y: "value", color: "batch" } }, [
            { value: 1, batch: 2 },
            { value: 3, batch: "" },
            { value: 4 },
        ]);
        expect(seriesOf(scatter)[0]?.data).toEqual([[1, 1, 2]]);
    });
});
