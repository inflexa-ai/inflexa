import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";

import { drawSliceOf } from "../../contracts/cell-draw-order.js";
import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { registerChartParts } from "../chart-draw.js";
import { renderChartSvg } from "../chart-export.js";
import { deriveView } from "../derive-view.js";
import { CHART_PALETTE, chartPageSize, MUTED_CHART_COLOR } from "../design.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { viewTable, type ChartView, type ViewTable } from "../view-rows.js";
import { workbenchChart, type WorkbenchChart } from "../workbench-chart.js";
import { optionArray, optionAt, optionList, pointRows, seriesOf } from "./options.js";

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
const PAGE = { widthPx: 600, heightPx: 400 };
const VOLCANO = { type: "volcano", x: "effect", y: "p", label: "gene" } as const;

function viewOf(chart: TableInput["chart"], more: Partial<TableInput> = {}): ChartView {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart, ...more });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const tableOf = (rows: readonly ChartRow[]): ViewTable => viewTable(Object.keys(rows[0] ?? {}), rows, true);

const chartOf = (view: ChartView, rows: readonly ChartRow[] = GENES): WorkbenchChart =>
    workbenchChart(view, { table: tableOf(rows), trees: {} }, PAGE)._unsafeUnwrap();

/** The points of each series that has rows: the name of the series, the place in the file, and the coordinates. */
function pointsOf({ option, rows }: WorkbenchChart) {
    return seriesOf(option).flatMap(({ name, data }, index) => {
        if (rows[index] === undefined) return [];
        const places = pointRows(rows[index]);
        const pairs = data instanceof Float64Array ? Array.from(places, (_, i) => [data[2 * i], data[2 * i + 1]]) : isUnknownArray(data) ? data : [];
        expect(pairs).toHaveLength(places.length);
        return pairs.map((pair, i) => ({ name, row: places[i], pair }));
    });
}

/** The color that the chart runtime draws for each named series with points. */
function drawnColors(option: EchartOption): Map<string, unknown> {
    registerChartParts(echarts);
    const chart = echarts.init(null, chartPageSize(320).theme, { renderer: "svg", ssr: true, width: 600, height: 400 });
    try {
        chart.setOption(option);
        return new Map(
            seriesOf(option).flatMap(({ name, data }, seriesIndex) =>
                typeof name !== "string" || (isUnknownArray(data) && data.length === 0) ? [] : [[name, chart.getVisual({ seriesIndex }, "color")]],
            ),
        );
    } finally {
        chart.dispose();
    }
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
        expect(seriesOf(option).filter(({ tooltip }) => tooltip !== undefined)).toEqual([]);
        expect([optionAt(option, "xAxis").name, optionAt(option, "yAxis").name]).toEqual([undefined, undefined]);
    });

    it("scenario: Each filter together leaves no row", () => {
        const filters: TableInput["filters"] = [{ kind: "number", column: "effect", test: "greaterThan", value: 100 }];

        expect(workbenchChart(viewOf(VOLCANO, { filters }), { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrapErr()).toStartWith(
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

    it("a lasso around the drawn place of a p value of 0 keeps its row", () => {
        const { zeroAt = Number.NaN } = chartOf(viewOf(VOLCANO)).axes.y;
        const corners = [
            [1.5, zeroAt - 0.1],
            [2.5, zeroAt - 0.1],
            [2.5, zeroAt + 0.1],
            [1.5, zeroAt + 0.1],
        ].map(([x = 0, height = 0]): [number, number] => [x, 10 ** -height]);
        const y = { column: "p", log: true, zero: 10 ** -zeroAt };
        const region = { kind: "lasso", x: { column: "effect" }, y, corners } as const;

        expect(pointsOf(chartOf(viewOf(VOLCANO, { filters: [{ kind: "region", region }] }))).map(({ row }) => row)).toEqual([3]);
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

    it.each([
        ["an MA plot", { type: "ma", x: "depth", y: "effect", p: "p", label: "gene" }, [0, 1, 2, 3, 4, 5]],
        ["a Manhattan plot", { type: "manhattan", x: "depth", y: "p", group: "arm", label: "gene" }, [0, 1, 2, 3, 4]],
        ["a QQ plot", { type: "qq", x: "depth", y: "effect" }, [0, 1, 2, 3, 4, 5]],
        ["a PCA", { type: "pca", x: "depth", y: "effect", group: "arm", label: "gene" }, [0, 1, 2, 3, 4, 5]],
        ["a PCA with shapes", { type: "pca", x: "depth", y: "effect", shape: "arm" }, [0, 1, 2, 3, 4, 5]],
    ] as const)("each point of %s gives its row", (_name, chart, rows) => {
        const points = pointsOf(chartOf(viewOf(chart)));

        expect(points.map(({ row }) => row ?? -1).sort((a, b) => a - b)).toEqual([...rows]);
        for (const { row, pair } of points) {
            const place = parseUnknownRecord(pair)?.value ?? pair;
            expect(isUnknownArray(place) ? place[0] : place).toBe(GENES[row ?? -1]?.depth);
        }
    });

    it.each([
        ["a PCA", { type: "pca", x: "depth", y: "effect", shape: "arm" }, { x: "depth", y: "effect" }],
        ["a UMAP", { type: "embedding", x: "depth", y: "effect", group: "arm" }, { x: "depth →", y: "effect →" }],
    ] as const)("the titles of %s stand beside the option, and it has no height of p = 0", (_name, chart, titles) => {
        const { axes, option } = chartOf(viewOf(chart));

        expect({ x: axes.x.title, y: axes.y.title }).toEqual(titles);
        expect(JSON.stringify([option.xAxis, option.yAxis])).not.toContain('"name"');
        expect(axes.y.zeroAt).toBeUndefined();
    });

    it("scenario: A figure of more plots", () => {
        const rows = [1, 2, 3].map((rank) => ({ rank, score: rank / 10, hit: rank % 2, metric: 2 - rank }));

        const { axes, option } = chartOf(viewOf({ type: "gsea", x: "rank", y: "score", hit: "hit", metric: "metric" }), rows);

        expect(axes.y.title).toBe("Enrichment score");
        expect(optionArray(option, "yAxis").map(({ name }) => name)).toEqual([undefined, undefined, "Ranked metric"]);
    });

    it.each([
        ["a scatter plot with a muted group first", { type: "scatter", x: "effect", y: "depth", group: "state" }],
        ["a scatter plot with a size for each point", { type: "scatter", x: "effect", y: "depth", group: "state", size: "depth" }],
        ["a volcano plot", VOLCANO],
        ["a volcano plot with groups", { ...VOLCANO, group: "state" }],
        ["a PCA", { type: "pca", x: "depth", y: "effect", group: "state" }],
        ["a UMAP", { type: "embedding", x: "depth", y: "effect", group: "state" }],
    ] as const)("the groups of %s have the colors that the agent sees", (_name, chart) => {
        const states = ["Not significant", "Alpha", "Beta"];
        const rows = GENES.map((row, index) => ({ ...row, state: states[index % 3] ?? "" }));
        const view = viewOf(chart);

        const { option, colors } = chartOf(view, rows);

        const ofAgent = drawnColors(deriveView(view, { table: tableOf(rows), trees: {} })._unsafeUnwrap().option);
        const ofApp = drawnColors(option);
        expect(colors.size).toBeGreaterThan(1);
        for (const [name, color] of colors) {
            expect(ofApp.get(name)).toBe(color);
            const [, drawn] = [...ofAgent].find(([drawnName]) => drawnName.startsWith(name)) ?? [];
            expect(drawn).toBe(color);
        }
        if (chart.type === "scatter" || chart.type === "embedding" || ("group" in chart && chart.type === "volcano"))
            expect(states.map((state) => colors.get(state))).toEqual([MUTED_CHART_COLOR, CHART_PALETTE[0], CHART_PALETTE[1]]);
    });

    it("scenario: A filter on a map", () => {
        const rows = Array.from({ length: 2_000 }, (_, index) => ({ ...GENES[0], depth: index, effect: index, state: `s${String(index % 3)}` }));
        const filters = [{ kind: "number", column: "depth", test: "greaterThanOrEqual", value: 700 }] as const;

        const chart = chartOf(viewOf({ type: "embedding", x: "depth", y: "effect", group: "state" }, { filters: [...filters] }), rows);

        const slices = chart.rows.flatMap((row) => (row === undefined ? [] : pointRows(row).map(drawSliceOf)));
        for (const { name, row, pair } of pointsOf(chart)) expect([name, pair]).toEqual([`s${String((row ?? 0) % 3)}`, [row, row]]);
        expect(slices).toHaveLength(1_300);
        expect(slices).toEqual([...slices].sort((a, b) => a - b));
    });

    it("scenario: A filter that removes a group", () => {
        const rows = Array.from({ length: 2_000 }, (_, index) => ({ depth: index, effect: index, state: `s${String(index % 4)}` }));
        const chart = { type: "embedding", x: "depth", y: "effect", group: "state" } as const;
        const layersOf = (filters: TableInput["filters"]): unknown[] =>
            seriesOf(chartOf(viewOf(chart, { filters }), rows).option)
                .map(({ name }) => name)
                .filter((name) => name !== "Category names");

        const all = layersOf([]);
        const some = layersOf([{ kind: "set", column: "state", values: ["s0", "s2"], exclude: true }]);

        expect(all.slice(0, 8)).toEqual(["s0", "s1", "s2", "s3", "s3", "s0", "s1", "s2"]);
        expect(some.length).toBeGreaterThan(8);
        expect(some).toEqual(all.filter((name) => name === "s1" || name === "s3"));
        // The rows of the group s3 come first in this view, and the file still has s1 first.
        const late = layersOf([{ kind: "number", column: "depth", test: "greaterThanOrEqual", value: 3 }]);
        expect(late.slice(0, 4)).toEqual(["s0", "s1", "s2", "s3"]);
    });

    it("scenario: A value outside the categories", () => {
        const rows = Array.from({ length: 2_000 }, (_, index) => ({ depth: index, effect: index, state: `s${String(index % 3)}` }));
        const view = viewOf({ type: "embedding", x: "depth", y: "effect", group: "state" });
        const mapOf = (states: readonly string[]): EchartOption => {
            const table = viewTable(["depth", "effect", "state"], rows, true, new Map([["state", states]]));
            return workbenchChart(view, { table, trees: {} }, PAGE)._unsafeUnwrap().option;
        };
        const firstLayers = (option: EchartOption): unknown[] =>
            seriesOf(option)
                .map(({ name }) => name)
                .slice(0, 12);

        const plain = mapOf([]);
        const ordered = mapOf(["s2", "empty", "s0"]);

        expect(firstLayers(plain)).toEqual(["s0", "s1", "s2", "s2", "s0", "s1", "s1", "s2", "s0", "s0", "s1", "s2"]);
        // The groups of the file are s2, empty, s0, s1, and each slice moves them by one place. The fourth slice is the first
        // one whose order shows that the empty category has a place.
        expect(firstLayers(ordered)).toEqual(["s2", "s0", "s1", "s1", "s2", "s0", "s0", "s1", "s2", "s0", "s1", "s2"]);
        expect([...drawnColors(ordered)].sort()).toEqual([...drawnColors(plain)].sort());
    });

    it.each([
        [1_999, false],
        [2_000, true],
    ])("the layers of a map of %d cells all have one shape", (count, isPath) => {
        const rows = Array.from({ length: count }, (_, index) => ({ depth: index, effect: index, state: `s${String(index % 3)}` }));

        const { option, rows: places } = chartOf(viewOf({ type: "embedding", x: "depth", y: "effect", group: "state" }), rows);

        const layers = seriesOf(option).filter((_series, index) => places[index] !== undefined);
        const sizes = layers.map(({ data }) => (data instanceof Float64Array ? data.length / 2 : Number.NaN));
        expect(layers.length).toBeGreaterThan(3);
        expect(layers.map(({ large, largeThreshold }, index) => large === true && (sizes[index] ?? 0) >= Number(largeThreshold))).toEqual(
            layers.map(() => isPath),
        );
    });

    it("two groups with one name in the legend have one color, as the agent sees them", () => {
        const arms = ["Group_A", "Group A", "Beta"];
        const rows = GENES.map((row, index) => ({ ...row, arm: arms[index % 3] ?? "" }));

        const view = viewOf({ type: "scatter", x: "effect", y: "depth", group: "arm" });

        const { colors } = chartOf(view, rows);

        const ofAgent = drawnColors(deriveView(view, { table: tableOf(rows), trees: {} })._unsafeUnwrap().option);
        expect([ofAgent.get("Group A"), ofAgent.get("Beta")]).toEqual([CHART_PALETTE[0], CHART_PALETTE[1]]);
        expect([...colors]).toEqual([
            ["Group_A", CHART_PALETTE[0]],
            ["Group A", CHART_PALETTE[0]],
            ["Beta", CHART_PALETTE[1]],
        ]);
    });

    it("points with their own colors have no color of a group", () => {
        const manhattan = chartOf(viewOf({ type: "manhattan", x: "depth", y: "p", group: "arm" }));

        expect([...manhattan.colors.keys()].sort()).toEqual(["A", "B"]);
        const zeros = seriesOf(manhattan.option).find(({ name }) => name === "p = 0");
        expect(optionAt(zeros ?? {}, "itemStyle").color).toBeUndefined();
        expect(chartOf(viewOf({ type: "scatter", x: "effect", y: "p", color: "depth" })).colors.size).toBe(0);
    });

    it.each([
        [1_999, 1_999],
        [2_000, 1],
    ])("a layer of %i points draws as %i paths", (count, paths) => {
        const rows = Array.from({ length: count }, (_, i) => ({ x: Math.sin(i), y: Math.cos(i * 1.7) }));
        const pathsOf = (table: readonly ChartRow[]): number =>
            renderChartSvg(echarts, chartOf(viewOf({ type: "scatter", x: "x", y: "y" }), table).option, chartPageSize(320))
                ._unsafeUnwrap()
                .split("<path").length;

        // Two points give the axes their range, thus the other paths of both pictures are near equal.
        const others = pathsOf(rows.slice(0, 2)) - 2;
        expect(Math.abs(pathsOf(rows) - others - paths)).toBeLessThan(10);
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

        expect(facts.groups).toEqual([{ name: `${"g".repeat(199)}…`, rows: 2 }]);
        expect(seriesOf(option).map(({ name }) => name)).toEqual(facts.groups.map(({ name }) => name));
        expect([...colors.keys()]).toEqual(facts.groups.map(({ name }) => name));
    });

    it("scenario: The table is in a worker of the app", () => {
        for (const chart of [
            VOLCANO,
            { ...VOLCANO, group: "arm" },
            { ...VOLCANO, color: "depth" },
            { type: "scatter", x: "effect", y: "p", group: "arm" },
        ] as const) {
            const made = chartOf(viewOf(chart));

            expect(structuredClone(made)).toEqual(made);
        }
    });
});

describe("the colors of a volcano plot", () => {
    const PROCESSES = ["Not significant", "Immune", "Cell cycle", "Immune", "", "Cell cycle"];
    // The gene with the p value 0 has the largest mean of the genes with a p value.
    const MEANS = [10, 20, 30, 900, "", 5_000];
    const ROWS = GENES.map((row, index): ChartRow => ({ ...row, process: PROCESSES[index] ?? "", mean: MEANS[index] ?? "" }));
    const TABLE = viewTable(["gene", "effect", "p", "arm", "depth", "process", "mean"], ROWS, true);
    const BY_PROCESS = { ...VOLCANO, group: "process" } as const;
    const BY_MEAN = { ...VOLCANO, color: "mean" } as const;
    const made = (chart: TableInput["chart"], more?: Partial<TableInput>): WorkbenchChart =>
        workbenchChart(viewOf(chart, more), { table: TABLE, trees: {} }, PAGE)._unsafeUnwrap();
    const guidesOf = ({ option }: WorkbenchChart): unknown[] =>
        seriesOf(option)
            .filter(({ id }) => id === undefined)
            .flatMap(({ markLine }) => optionList(parseUnknownRecord(markLine)?.data ?? []))
            .map((line) => [parseUnknownRecord(line)?.xAxis, parseUnknownRecord(line)?.yAxis]);
    const refusalOf = (chart: TableInput["chart"], rows: readonly ChartRow[]): string =>
        workbenchChart(viewOf(chart), { table: tableOf(rows), trees: {} }, PAGE)._unsafeUnwrapErr();

    it("scenario: Colors by a category", () => {
        const [plain, chart] = [made(VOLCANO), made(BY_PROCESS)];

        expect(pointsOf(chart).map(({ name, row }) => [name, row])).toEqual([
            ["Not significant", 0],
            ["Immune", 1],
            ["Cell cycle", 2],
            [undefined, 4],
            ["Immune", 3],
        ]);
        expect([...chart.colors]).toEqual([
            ["Not significant", MUTED_CHART_COLOR],
            ["Immune", CHART_PALETTE[0]],
            ["Cell cycle", CHART_PALETTE[1]],
        ]);
        expect(chart.facts.names).toEqual(plain.facts.names);
        expect(chart.facts.names).toEqual(["ZERO", "TP53"]);
        expect(guidesOf(chart)).toEqual(guidesOf(plain));
        expect(chart.axes).toEqual(plain.axes);
        expect(chart.thresholds).toEqual(plain.thresholds);
    });

    it("scenario: A gene with no group and a gene with no number", () => {
        const byProcess = made(BY_PROCESS);
        const place = byProcess.rows.findIndex((rows) => rows !== undefined && pointRows(rows).includes(4));

        expect(optionAt(seriesOf(byProcess.option)[place] ?? {}, "itemStyle").color).toBe(MUTED_CHART_COLOR);
        expect(byProcess.facts.groups).toEqual([
            { name: "Immune", rows: 2 },
            { name: "Cell cycle", rows: 2 },
            { name: "Not significant", rows: 1 },
        ]);
        const byMean = made({ ...BY_MEAN, thresholds: { significance: 0.9, effect: 0.05 } });
        const gray = seriesOf(byMean.option)[byMean.rows.findIndex((rows) => rows !== undefined && pointRows(rows).includes(4))];
        expect(optionAt(gray ?? {}, "itemStyle").color).toBe(MUTED_CHART_COLOR);
        expect(
            pointsOf(byMean)
                .map(({ row }) => row)
                .sort(),
        ).toEqual([0, 1, 2, 3, 4]);
        expect(byMean.facts.names).toContain("FLAT");
    });

    it("scenario: Colors by a number", () => {
        const { option, rows, colors, axes, facts } = made(BY_MEAN);

        const zero = rows.findIndex((row) => row !== undefined && pointRows(row).includes(3));
        const [map] = optionArray(option, "visualMap");
        // The gene with the mean 5,000 has no p value, thus it is not in the plot.
        expect(map).toMatchObject({ dimension: 2, min: 10, max: 900, seriesIndex: [0, zero] });
        expect(seriesOf(option)[0]?.data).toContainEqual({ name: "TP53", value: [3, 3, 20] });
        expect(seriesOf(option)[zero]?.data).toEqual([{ name: "ZERO", value: [2, axes.y.zeroAt, 900] }]);
        expect(colors.size).toBe(0);
        expect(facts.names).toEqual(["ZERO", "TP53"]);
        registerChartParts(echarts);
        const svg = renderChartSvg(echarts, option, chartPageSize(320))._unsafeUnwrap();
        expect(svg).toContain("ZERO");
    });

    it("scenario: A hidden category", () => {
        const chart = made(BY_PROCESS, { look: { hiddenGroups: ["Immune"] } });

        expect(pointsOf(chart).map(({ row }) => row)).toEqual([0, 2, 4]);
        expect(chart.colors.get("Cell cycle")).toBe(CHART_PALETTE[1]);
        expect(guidesOf(chart)).toEqual(guidesOf(made(VOLCANO)));
        expect(pointsOf(made(BY_PROCESS, { look: { hiddenGroups: [null] } })).map(({ row }) => row)).not.toContain(4);
    });

    it("two values with one name in the legend keep their own rows, and have one color", () => {
        const arms = ["Group_A", "Group A", "Beta"];
        const rows = GENES.map((row, index) => ({ ...row, arm: arms[index % 3] ?? "" }));

        const chart = chartOf(viewOf({ type: "volcano", x: "effect", y: "p", group: "arm" }), rows);

        expect(pointsOf(chart).map(({ name, row }) => [name, row])).toEqual([
            ["Group_A", 0],
            ["Group A", 1],
            ["Group A", 4],
            ["Beta", 2],
            ["Group_A", 3],
        ]);
        expect([...chart.colors.values()]).toEqual([CHART_PALETTE[0], CHART_PALETTE[0], CHART_PALETTE[1]]);
    });

    it("scenario: A column with a value for each gene", () => {
        const rowsOf = (count: number): ChartRow[] => Array.from({ length: count }, (_, index) => ({ gene: `G${String(index)}`, effect: index, p: 0.5 }));
        const chart = { type: "volcano", x: "effect", y: "p", group: "gene" } as const;

        expect(workbenchChart(viewOf(chart), { table: tableOf(rowsOf(500)), trees: {} }, PAGE).isOk()).toBe(true);
        expect(refusalOf(chart, rowsOf(501))).toBe('The group column "gene" has 501 groups, and a volcano plot takes 500 at most.');
    });

    it.each(["scatter", "volcano"] as const)("scenario: A color column of texts, in a %s plot", (type) => {
        const refusal = refusalOf({ type, x: "effect", y: "p", color: "gene" }, GENES);

        expect(refusal).toContain('The color column "gene" holds no number');
        // The one number is in a row that draws no point.
        const rows = [
            { gene: "A", effect: 2, p: 0.001, mean: "" },
            { gene: "B", effect: "", p: "", mean: 5_000 },
        ];
        expect(refusalOf({ type, x: "effect", y: "p", color: "mean" }, rows)).toContain('The color column "mean" holds no number');
    });

    it("scenario: No cut-off of the effect", () => {
        const rows = [...GENES, { gene: "SMALL", effect: 0.1, p: 0.001, arm: "A", depth: 7 }, { gene: "STILL", effect: 0, p: 0.001, arm: "A", depth: 8 }];

        const chart = chartOf(viewOf({ ...VOLCANO, thresholds: { significance: 0.05, effect: 0 } }), rows);

        const sideOf = new Map(pointsOf(chart).map(({ name, row }) => [row, name]));
        expect([sideOf.get(6), sideOf.get(7), sideOf.get(2)]).toEqual(["Up", "Below a threshold", "Down"]);
        expect(guidesOf(chart).filter((line) => isUnknownArray(line) && line[0] !== undefined)).toStrictEqual([[0, undefined]]);
        expect(chart.thresholds).toEqual({ significance: 0.05, effect: 0 });
    });
});

describe("the null points of a dense plot", () => {
    it.each([
        ["an MA plot", { type: "ma", x: "depth", y: "effect", p: "p" }],
        ["a volcano plot", { type: "volcano", x: "effect", y: "p" }],
        ["a volcano plot with groups", { type: "volcano", x: "effect", y: "p", group: "state" }],
        ["a volcano plot with a scale", { type: "volcano", x: "effect", y: "p", color: "mean" }],
    ] as const)("draw under the other points of %s", (_name, chart) => {
        const rows = GENES.map((row, index) => ({ ...row, state: index % 2 === 0 ? "ns" : "Immune", mean: index % 2 === 0 ? "" : index }));
        const { option } = chartOf(viewOf(chart), rows);

        const svg = renderChartSvg(echarts, option, chartPageSize(320))._unsafeUnwrap();
        const fills = svg.split("<path").flatMap((part) => {
            const fill = part.split(' fill="')[1]?.split('"')[0];
            return fill === undefined || fill === "none" ? [] : [fill];
        });
        const nulls = fills.flatMap((fill, place) => (fill === MUTED_CHART_COLOR ? [place] : []));
        const others = fills.flatMap((fill, place) => (fill === MUTED_CHART_COLOR ? [] : [place]));
        expect([nulls.length, others.length]).not.toContain(0);
        expect(Math.max(...nulls)).toBeLessThan(Math.min(...others));
    });
});

describe("the paint of many points", () => {
    /** `groups` layers with the same count of points. */
    const rows = (count: number, groups = 1): ChartRow[] =>
        Array.from({ length: count }, (_, i) => ({ x: Math.sin(i), y: Math.cos(i * 7), p: 0.5, arm: "a", group: `g${String(i % groups)}`, depth: i }));

    /** Whether each layer of points draws as one path. */
    const pathsOf = (option: EchartOption): boolean[] =>
        seriesOf(option).flatMap(({ type, large, largeThreshold, data, label }) => {
            // The names of the groups of a map are a layer too.
            if (parseUnknownRecord(label)?.show === true) return [];
            const points = data instanceof Float64Array ? data.length / 2 : optionList(data).length;
            return type !== "scatter" || points === 0 ? [] : [large === true && points >= Number(largeThreshold)];
        });

    /** The paint in the app, after a check that the picture has the same one. */
    function paintOf(chart: TableInput["chart"], table: readonly ChartRow[]): boolean[] {
        const [view, tables] = [viewOf(chart, { look: { samples: chart?.type === "box" ? true : null } }), { table: tableOf(table), trees: {} }];
        const app = pathsOf(workbenchChart(view, tables, PAGE)._unsafeUnwrap().option);
        expect(app).toEqual(pathsOf(deriveView(view, tables)._unsafeUnwrap().option));
        return app;
    }

    it.each([
        ["a scatter plot", { type: "scatter", x: "x", y: "y" }],
        ["a volcano plot", { type: "volcano", x: "x", y: "p" }],
        ["the samples of a box plot", { type: "box", x: "arm", y: "y" }],
    ] as const)("scenario: The same paint in the app and in the picture, for %s", (_name, chart) => {
        expect([paintOf(chart, rows(1_999)), paintOf(chart, rows(2_000))]).toEqual([[false], [true]]);
    });

    it("scenario: Many small layers", () => {
        const chart = { type: "scatter", x: "x", y: "y", group: "group" } as const;

        expect(paintOf(chart, rows(10_000, 10))).toEqual(Array.from({ length: 10 }, () => false));
        expect(paintOf(chart, rows(12_000, 10))).toEqual(Array.from({ length: 10 }, () => true));
    });

    it("the layers of a map count together", () => {
        const chart = { type: "embedding", x: "x", y: "y", group: "group" } as const;

        expect(new Set(paintOf(chart, rows(1_999, 3)))).toEqual(new Set([false]));
        expect(new Set(paintOf(chart, rows(2_000, 3)))).toEqual(new Set([true]));
    });

    it("points with a scale of colors stay single points", () => {
        expect(paintOf({ type: "scatter", x: "x", y: "y", color: "depth" }, rows(12_000))).toEqual([false]);
    });
});
