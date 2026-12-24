import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";

import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { renderChartSvg } from "../chart-export.js";
import type { ChartRow } from "../chart.js";
import { deriveView } from "../derive-view.js";
import { chartPageSize } from "../design.js";
import { viewTable, type ChartView, type ViewTable } from "../view-rows.js";
import { workbenchChart, type WorkbenchChart } from "../workbench-chart.js";
import { optionAt, seriesOf } from "./options.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;

const GENES: readonly ChartRow[] = [
    { gene: "GONE", effect: 9, p: 0.5, arm: "A", depth: 1 },
    { gene: "TP53", effect: 3, p: 0.001, arm: "A", depth: 2 },
    { gene: "TP53", effect: -3, p: 0.002, arm: "B", depth: 3 },
    { gene: "ZERO", effect: 2, p: 0, arm: "A", depth: 4 },
    { gene: "FLAT", effect: 0.1, p: 0.8, arm: "B", depth: 5 },
    { gene: "NONE", effect: 1, arm: "A", depth: 6 },
];
const WITHOUT_GONE: TableInput["filters"] = [{ kind: "set", column: "gene", values: ["GONE"], exclude: true }];
const VOLCANO = { type: "volcano", x: "effect", y: "p", label: "gene" } as const;

function viewOf(chart: TableInput["chart"], more: Partial<TableInput> = {}): ChartView {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart, ...more });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const tableOf = (rows: readonly ChartRow[]): ViewTable => viewTable(Object.keys(rows[0] ?? {}), rows, true);

const chartOf = (view: ChartView, rows: readonly ChartRow[] = GENES): WorkbenchChart =>
    workbenchChart(view, { table: tableOf(rows), trees: {} })._unsafeUnwrap();

/** The points of each series that has rows: the name of the series, the place in the file, and the coordinates. */
function pointsOf({ option, rows }: WorkbenchChart) {
    return seriesOf(option).flatMap(({ name, data }, index) => {
        const places = rows[index];
        if (places === undefined) return [];
        const pairs = data instanceof Float64Array ? Array.from(places, (_, i) => [data[2 * i], data[2 * i + 1]]) : isUnknownArray(data) ? data : [];
        expect(pairs).toHaveLength(places.length);
        return pairs.map((pair, i) => ({ name, row: places[i], pair }));
    });
}

describe("the chart of a view for the workbench", () => {
    it("scenario: A volcano plot with a filter", () => {
        const view = viewOf(VOLCANO, { filters: WITHOUT_GONE });

        const { facts, option } = chartOf(view);

        const ofAgent = deriveView(view, { table: tableOf(GENES), trees: {} })._unsafeUnwrap();
        expect(facts).toEqual(ofAgent.facts);
        expect(facts.rows).toEqual({ file: 6, shown: 5 });
        expect(facts.names).toEqual(["ZERO", "TP53"]);
        for (const part of ["legend", "tooltip", "toolbox"]) expect(option[part]).toBeUndefined();
        expect([optionAt(option, "xAxis").name, optionAt(option, "yAxis").name]).toEqual([undefined, undefined]);
    });

    it("scenario: Each filter together leaves no row", () => {
        const filters: TableInput["filters"] = [{ kind: "number", column: "effect", test: "greaterThan", value: 100 }];

        expect(workbenchChart(viewOf(VOLCANO, { filters }), { table: tableOf(GENES), trees: {} })._unsafeUnwrapErr()).toStartWith(
            "no row passes the filters of the view, and the file has 6 rows",
        );
    });

    it("scenario: A volcano plot with no thresholds", () => {
        const chart = chartOf(viewOf(VOLCANO));

        expect(chart.thresholds).toEqual({ significance: 0.05, effect: 1 });
        expect(new Set(pointsOf(chart).map(({ name }) => name))).toEqual(new Set(["Down", "Up", "Below a threshold"]));
        expect([...chart.colors.keys()].sort()).toEqual(chart.facts.groups.map(({ name }) => name).sort());
        expect(chartOf(viewOf({ ...VOLCANO, thresholds: { significance: 0.01, effect: 2 } })).thresholds).toEqual({ significance: 0.01, effect: 2 });
        expect(chartOf(viewOf({ type: "ma", x: "depth", y: "effect", p: "p" })).thresholds).toEqual({ significance: 0.1 });
        expect(chartOf(viewOf({ type: "scatter", x: "effect", y: "p" })).thresholds).toBeUndefined();
    });

    it("scenario: Two points with one name, and a p value of 0", () => {
        const points = pointsOf(chartOf(viewOf(VOLCANO, { filters: WITHOUT_GONE })));

        expect(points.map(({ name, row, pair }) => [name, row, isUnknownArray(pair) ? pair[0] : pair])).toEqual([
            ["Down", 2, -3],
            ["Up", 1, 3],
            ["Below a threshold", 4, 0.1],
            ["Up", 3, 2],
        ]);
    });

    it.each([
        ["a scatter plot", { type: "scatter", x: "effect", y: "p" }],
        ["a scatter plot with groups", { type: "scatter", x: "effect", y: "p", group: "arm" }],
        ["a scatter plot with names", { type: "scatter", x: "effect", y: "p", label: "gene" }],
        ["a scatter plot with a color for each point", { type: "scatter", x: "effect", y: "p", color: "depth" }],
        ["a UMAP", { type: "embedding", x: "effect", y: "p", group: "arm" }],
    ] as const)("the points of %s give their rows", (_name, chart) => {
        const points = pointsOf(chartOf(viewOf(chart, { filters: WITHOUT_GONE })));

        const drawn = points.map(({ row, pair }) => ({ row, place: isUnknownArray(pair) ? pair.slice(0, 2) : [] }));
        expect(drawn.filter(({ row }) => row !== 5).sort((a, b) => (a.row ?? 0) - (b.row ?? 0))).toEqual(
            [1, 2, 3, 4].map((row) => ({ row, place: [GENES[row]?.effect, GENES[row]?.p] })),
        );
    });

    it("scenario: A scatter plot with a color for each point", () => {
        const [series] = seriesOf(chartOf(viewOf({ type: "scatter", x: "effect", y: "p", color: "depth" })).option);

        expect(series?.data).toContainEqual([3, 0.001, 2]);
    });

    it("scenario: A scatter plot of 200,000 rows", () => {
        const rows = Array.from({ length: 200_000 }, (_, i) => ({ x: Math.sin(i), y: Math.cos(i * 1.7), name: `G${String(i % 50)}` }));

        const { option } = chartOf(viewOf({ type: "scatter", x: "x", y: "y", label: "name" }), rows);

        const [series] = seriesOf(option);
        expect(series?.data).toBeInstanceOf(Float64Array);
        expect(series?.data).toHaveLength(400_000);
        expect(renderChartSvg(echarts, option, chartPageSize(320))._unsafeUnwrap().split("<path").length).toBeLessThan(100);
    });

    it("scenario: A box on a volcano plot", () => {
        const { axes } = chartOf(viewOf(VOLCANO));

        expect(axes.x).toEqual({ title: "log2 fold change", scale: "linear" });
        // The largest finite height is the one of p = 0.001, and p = 0 draws there.
        expect(axes.y).toEqual({ title: "−log10(p)", scale: "neg_log10", zeroAt: 3 });
        expect(chartOf(viewOf({ type: "ma", x: "depth", y: "effect" })).axes.x.scale).toBe("log");
        expect(chartOf(viewOf({ type: "scatter", x: "effect", y: "p" })).axes.y).toEqual({ title: "p", scale: "linear", zeroAt: undefined });
    });

    it("the option draws the colors that stand beside it", () => {
        const { option, colors } = chartOf(viewOf({ type: "scatter", x: "effect", y: "p", group: "arm" }));

        const svg = renderChartSvg(echarts, option, chartPageSize(320))._unsafeUnwrap();
        expect([...colors.keys()]).toEqual(["A", "B"]);
        for (const color of colors.values()) expect(svg).toContain(color);
    });

    it("a long name of a group is the same in the series, the colors, and the facts", () => {
        const long = "g".repeat(1_000);
        const { option, colors, facts } = chartOf(
            viewOf({ type: "scatter", x: "x", y: "y", group: "arm" }),
            [1, 2].map((x) => ({ x, y: x, arm: long })),
        );

        expect(facts.groups).toEqual([{ name: `${"g".repeat(200)}…`, rows: 2 }]);
        expect(seriesOf(option).map(({ name }) => name)).toEqual(facts.groups.map(({ name }) => name));
        expect([...colors.keys()]).toEqual(facts.groups.map(({ name }) => name));
    });

    it("scenario: The table is in a worker of the app", () => {
        for (const chart of [VOLCANO, { type: "scatter", x: "effect", y: "p", group: "arm" } as const]) {
            const made = chartOf(viewOf(chart));

            expect(structuredClone(made)).toEqual(made);
        }
    });
});
