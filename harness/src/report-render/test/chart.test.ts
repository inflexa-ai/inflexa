import { textOf } from "../../lib/unknown-text.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { describe, expect, it } from "bun:test";

import type { ChartBlock, ChartComposition, ChartTransform } from "../../contracts/report-blocks.js";
import { deriveChartOption, deriveChart, GUIDE_CARRIER_ID, transformColumn, type ChartRow, type EchartOption } from "../chart.js";
import { loadChartRuntime } from "../chart-export.js";
import { MANHATTAN_P_THRESHOLD, VOLCANO_EFFECT_THRESHOLD, VOLCANO_P_THRESHOLD } from "../chart-presets.js";
import { exportOption } from "../chart-renderers.js";
import {
    CHART_EXPORT_SIZES,
    CHART_INK,
    CHART_PAGE_TEXT_PX,
    CHART_PAGE_WIDTH_PX,
    CHART_PALETTE,
    GUIDE_LINE_COLOR,
    MUTED_CHART_COLOR,
    SCATTER_CROWD_OPACITY,
    SCATTER_CROWD_SYMBOL_SIZE,
    SCATTER_HOVER_SYMBOL_SIZE,
} from "../design.js";
import { POINT_NAMES } from "../figures/dense.js";
import { optionList, optionNumber, optionOf } from "./options.js";

type Encoding = NonNullable<ChartBlock["encoding"]>;
type ChartType = NonNullable<ChartBlock["chartType"]>;

/** The declared display labels of a binding, keyed by the raw column name. */
type Labels = ChartBlock["binding"]["columnLabels"];

/** The arrangement of a bar, as the quick path states it. */
type Orientation = ChartBlock["orientation"];

/** Build a chart block. The binding declares a label only where a test states one. */
function chartBlock(
    chartType: ChartType,
    encoding: Encoding,
    extra: { id?: string; title?: string; caption?: string; labels?: Labels; orientation?: Orientation } = {},
): ChartBlock {
    return {
        kind: "chart",
        id: extra.id ?? "c1",
        binding: { kind: "artifact-table", path: "table.csv", hash: "sha256:00", columnLabels: extra.labels },
        chartType,
        encoding,
        orientation: extra.orientation,
        title: extra.title,
        caption: extra.caption,
    };
}

/** Build a chart block that carries one composition. The binding declares a label only where a test states one. */
function composedBlock(composition: ChartComposition, extra: { id?: string; title?: string; labels?: Labels } = {}): ChartBlock {
    return {
        kind: "chart",
        id: extra.id ?? "c1",
        binding: { kind: "artifact-table", path: "table.csv", hash: "sha256:00", columnLabels: extra.labels },
        composition,
        title: extra.title,
    };
}

/** Narrow one option field to an object. */
function asObj(value: unknown): Record<string, unknown> {
    return optionOf(value);
}

/** Narrow one option field to an array. */
function asArr(value: unknown): unknown[] {
    return optionList(value);
}

/**
 * The plotted pairs of one series. A bar of a small chart carries a value label, thus its item is an object
 * whose value is the pair. Every other item is the pair itself.
 */
function pairsOf(data: unknown): unknown[] {
    return asArr(data).map((item) => {
        const record = parseUnknownRecord(item);
        return record !== undefined ? record.value : item;
    });
}

/** Derive an option and unwrap the ok value, or fail the test on a refusal. */
function derive(block: ChartBlock, rows: ChartRow[], columns?: string[]): EchartOption {
    return deriveChartOption(block, rows, columns)._unsafeUnwrap();
}

describe("deriveChartOption bar", () => {
    const rows: ChartRow[] = [
        { day: "Mon", count: 5, cohort: "A" },
        { day: "Tue", count: 7, cohort: "A" },
        { day: "Mon", count: 3, cohort: "B" },
        { day: "Tue", count: 9, cohort: "B" },
    ];
    const block = chartBlock("bar", { x: "day", y: "count", group: "cohort" });

    it("derives the axes from the encoding, and titles the value axis alone", () => {
        const option = derive(block, rows);
        const xAxis = asObj(option.xAxis);
        const yAxis = asObj(option.yAxis);
        expect(xAxis.type).toBe("category");
        expect(xAxis.data).toEqual(["Mon", "Tue"]);
        // The category names state what the axis holds, thus the raw column name adds no title.
        expect("name" in xAxis).toBe(false);
        expect(yAxis.type).toBe("value");
        expect(yAxis.name).toBe("count");
    });

    it("gives one series per group in first-appearance order, with the pairs", () => {
        const option = derive(block, rows);
        const series = asArr(option.series);
        expect(series.length).toBe(2);
        expect(asObj(series[0]).name).toBe("A");
        expect(asObj(series[1]).name).toBe("B");
        expect(asObj(series[0]).barGap).toBe(0);
        expect(pairsOf(asObj(series[0]).data)).toEqual([
            ["Mon", 5],
            ["Tue", 7],
        ]);
        expect(pairsOf(asObj(series[1]).data)).toEqual([
            ["Mon", 3],
            ["Tue", 9],
        ]);
    });

    it("sets no title and carries the bottom legend that the normalizer adds for two series, with a square icon for each bar", () => {
        const option = derive(block, rows);
        expect("title" in option).toBe(false);
        expect(option.legend).toEqual({
            bottom: 0,
            data: [
                { name: "A", icon: "rect" },
                { name: "B", icon: "rect" },
            ],
        });
    });

    it("orders the categories by first appearance, not by sort", () => {
        const dayRows: ChartRow[] = [
            { day: "Day2", count: 1 },
            { day: "Day10", count: 2 },
            { day: "Day1", count: 3 },
        ];
        const option = derive(chartBlock("bar", { x: "day", y: "count" }), dayRows);
        expect(asObj(option.xAxis).data).toEqual(["Day2", "Day10", "Day1"]);
    });

    it("is deterministic: the double derivation is byte-identical", () => {
        const first = derive(block, rows);
        const second = derive(block, rows);
        expect(first).toEqual(second);
        expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    });
});

describe("the bar orientation", () => {
    /** The GSEA summary of the session: a long set name, and the enrichment score beside it. */
    const nesRows: ChartRow[] = [
        { set: "HALLMARK_HYPOXIA", nes: 2.41 },
        { set: "HALLMARK_G2M_CHECKPOINT", nes: -1.74 },
        { set: "HALLMARK_GLYCOLYSIS", nes: 2.18 },
    ];

    it("renders the category on y and the value on x, with every label", () => {
        const option = derive(chartBlock("bar", { x: "set", y: "nes" }, { orientation: "horizontal" }), nesRows);
        const xAxis = asObj(option.xAxis);
        const yAxis = asObj(option.yAxis);
        expect(yAxis.type).toBe("category");
        expect(yAxis.data).toEqual(["HALLMARK_HYPOXIA", "HALLMARK_G2M_CHECKPOINT", "HALLMARK_GLYCOLYSIS"]);
        expect(xAxis.type).toBe("value");
        // The long names are the reason for the arrangement, thus no label of the category axis drops.
        expect(asObj(yAxis.axisLabel).interval).toBe(0);
        // The rotation is an x-axis rule, thus a name up the y axis reads level.
        expect("rotate" in asObj(yAxis.axisLabel)).toBe(false);
        // The runtime draws the first category at the origin, thus the axis inverts to read top-down.
        expect(yAxis.inverse).toBe(true);
    });

    it("holds the category labels inside the grid, thus a long name draws whole", () => {
        const quick = derive(chartBlock("bar", { x: "set", y: "nes" }, { orientation: "horizontal" }), nesRows);
        const composed = derive(composedBlock({ series: [{ form: "bar", orientation: "horizontal", encoding: { x: "set", y: "nes" } }] }), nesRows);
        for (const option of [quick, composed]) {
            expect(asObj(option.grid).containLabel).toBe(true);
            // The normalizer fills only an unset key, thus the margins land beside the contained labels.
            expect(asObj(option.grid).left).toBe("10%");
        }
    });

    it("leaves the grid of a vertical bar to the normalizer alone", () => {
        const option = derive(chartBlock("bar", { x: "set", y: "nes" }), nesRows);
        expect("containLabel" in asObj(option.grid)).toBe(false);
        expect("inverse" in asObj(option.xAxis)).toBe(false);
    });

    it("leads each pair with the value, because the runtime reads the first member on x", () => {
        const option = derive(chartBlock("bar", { x: "set", y: "nes" }, { orientation: "horizontal" }), nesRows);
        expect(pairsOf(asObj(asArr(option.series)[0]).data)).toEqual([
            [2.41, "HALLMARK_HYPOXIA"],
            [-1.74, "HALLMARK_G2M_CHECKPOINT"],
            [2.18, "HALLMARK_GLYCOLYSIS"],
        ]);
    });

    it("lands the title of each column on the axis that draws it", () => {
        const option = derive(
            chartBlock("bar", { x: "set", y: "nes" }, { orientation: "horizontal", labels: { set: "Gene set", nes: "Normalized enrichment score" } }),
            nesRows,
        );
        expect(asObj(option.xAxis).name).toBe("Normalized enrichment score");
        expect(asObj(option.yAxis).name).toBe("Gene set");
        // An x axis takes the centered name, thus the value title clears the right margin of the grid.
        expect(asObj(option.xAxis).nameLocation).toBe("middle");
        // The declared category title turns upright in the middle beside its axis, as every y title does.
        expect(asObj(option.yAxis).nameLocation).toBe("middle");
        expect(asObj(option.yAxis).nameRotate).toBe(90);
    });

    it("states the fault of an orientation beside a type that is not a bar", () => {
        for (const chartType of ["line", "pie", "volcano"] as const) {
            const block = chartBlock(chartType, { x: "set", y: "nes", value: "nes", group: "set" }, { id: "o1", orientation: "horizontal" });
            const problem = deriveChartOption(block, nesRows)._unsafeUnwrapErr();
            expect(problem.blockId).toBe("o1");
            expect(problem.detail).toContain(chartType);
            expect(problem.detail).toContain("orientation");
        }
    });

    it("keeps the vertical arrangement of a bar that states no orientation", () => {
        const option = derive(chartBlock("bar", { x: "set", y: "nes" }), nesRows);
        expect(JSON.stringify(option)).toBe(
            JSON.stringify({
                xAxis: {
                    type: "category",
                    data: ["HALLMARK_HYPOXIA", "HALLMARK_G2M_CHECKPOINT", "HALLMARK_GLYCOLYSIS"],
                    axisLabel: { interval: 0 },
                },
                yAxis: {
                    type: "value",
                    boundaryGap: ["15%", "15%"],
                    name: "nes",
                    nameLocation: "middle",
                    nameRotate: 90,
                    nameGap: 10,
                    axisLabel: { interval: 0 },
                },
                series: [
                    {
                        type: "bar",
                        barGap: 0,
                        barCategoryGap: "20%",
                        data: [
                            { value: ["HALLMARK_HYPOXIA", 2.41], label: { show: true, position: "top", formatter: "2.41" } },
                            { value: ["HALLMARK_G2M_CHECKPOINT", -1.74], label: { show: true, position: "bottom", formatter: "−1.74" } },
                            { value: ["HALLMARK_GLYCOLYSIS", 2.18], label: { show: true, position: "top", formatter: "2.18" } },
                        ],
                    },
                ],
                legend: { show: false },
                grid: { top: "8%", bottom: "20%", left: "10%", right: "5%" },
            }),
        );
    });

    it("renders the NES chart horizontal, with the zero line on the value axis", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "bar", orientation: "horizontal", encoding: { x: "set", y: "nes" } }],
                annotations: [{ kind: "reference-line", axis: "x", value: 0 }],
            }),
            nesRows,
        );
        const yAxis = asObj(option.yAxis);
        expect(yAxis.type).toBe("category");
        // The rows arrive strongest-first, thus the inverted axis reads them down from the top.
        expect(yAxis.data).toEqual(["HALLMARK_HYPOXIA", "HALLMARK_G2M_CHECKPOINT", "HALLMARK_GLYCOLYSIS"]);
        expect(yAxis.inverse).toBe(true);
        expect(asObj(yAxis.axisLabel).interval).toBe(0);
        expect(asObj(option.grid).containLabel).toBe(true);
        expect(asObj(option.xAxis).type).toBe("value");
        // An annotation names a rendered axis, thus the zero of a horizontal bar stands on `x`. A guide with
        // no text shows no label, because a bare constant beside a line reads as a plotted value.
        const marks = asArr(asObj(asObj(asArr(option.series)[0]).markLine).data);
        expect(marks).toEqual([{ xAxis: 0, label: { show: false } }]);
    });

    it("swaps the pairs of a composition bar too, and keeps the category name on a named point", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "bar", orientation: "horizontal", encoding: { x: "set", y: "nes" } }],
                annotations: [{ kind: "point-labels", column: "nes", order: "desc", n: 1 }],
            }),
            nesRows,
        );
        const data = asArr(asObj(asArr(option.series)[0]).data);
        expect(pairsOf(data)[1]).toEqual([-1.74, "HALLMARK_G2M_CHECKPOINT"]);
        // The name of a bar is what it counts, thus the marked point still reads the category cell.
        expect(asObj(data[0]).name).toBe("HALLMARK_HYPOXIA");
        expect(asObj(data[0]).value).toEqual([2.41, "HALLMARK_HYPOXIA"]);
    });

    it("titles the rendered axes of a composition, thus a declared axes title names the axis it sits on", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "bar", orientation: "horizontal", encoding: { x: "set", y: "nes" } }],
                axes: { x: { title: "Enrichment" }, y: { title: "Pathway" } },
            }),
            nesRows,
        );
        expect(asObj(option.xAxis).name).toBe("Enrichment");
        expect(asObj(option.yAxis).name).toBe("Pathway");
    });

    // The rows of an enrichment table. Each block below gives the counts as `x` and the names as `y`.
    const exchangedRows: ChartRow[] = [
        { pathway: "Hypoxia", genes: 41, arm: "up" },
        { pathway: "Complement", genes: 11, arm: "up" },
    ];
    const exchanged = { x: "genes", y: "pathway" };
    it.each([
        ["a horizontal bar", chartBlock("bar", exchanged, { orientation: "horizontal" })],
        ["a vertical bar", chartBlock("bar", exchanged)],
        ["a bar with a transform", chartBlock("bar", { x: { column: "genes", transform: "log10" }, y: "pathway" }, { orientation: "horizontal" })],
        ["a stacked bar", chartBlock("stacked-bar", { ...exchanged, group: "arm" }, { orientation: "horizontal" })],
        ["a normalized bar", chartBlock("normalized-bar", { ...exchanged, group: "arm" })],
        ["a composition", composedBlock({ series: [{ form: "bar", orientation: "horizontal", encoding: exchanged }] })],
    ])("refuses the exchanged axes of %s", (_name, block) => {
        expect(deriveChartOption(block, exchangedRows)._unsafeUnwrapErr()).toMatchObject({
            kind: "invalid-chart-input",
            detail:
                'The column "pathway" holds no number, thus no bar has a length. In each orientation `x` names the category column and `y` names the value column. ' +
                "If `x` holds the values, exchange the two channels.",
        });
    });

    it.each([
        ["a bar", chartBlock("bar", { x: "pathway", y: { column: "change", transform: "log10" } })],
        ["a stacked bar", chartBlock("stacked-bar", { x: "pathway", y: { column: "change", transform: "log10" }, group: "arm" })],
        ["a composition", composedBlock({ series: [{ form: "bar", encoding: { x: "pathway", y: { column: "change", transform: "log10" } } }] })],
    ])("refuses %s whose transform leaves no value", (_name, block) => {
        const rows: ChartRow[] = [
            { pathway: "Hypoxia", change: 0, arm: "up" },
            { pathway: "Complement", change: -1, arm: "up" },
        ];
        expect(deriveChartOption(block, rows)._unsafeUnwrapErr()).toMatchObject({
            kind: "invalid-chart-input",
            detail: 'The transform `log10` gives no value for any row of the column "change", thus no bar has a length. Plot the column with no transform, or give a column with positive values.',
        });
    });

    // One cell of the value column holds no number. Its bar has no length, and each other bar draws.
    it.each([
        ["a composed bar", "vertical" as const, "yAxis", ["Hypoxia", 41]],
        ["a composed horizontal bar", "horizontal" as const, "xAxis", [41, "Hypoxia"]],
    ])("draws %s on a value axis when one cell holds no number", (_name, orientation, valueAxis, bar) => {
        const rows: ChartRow[] = [
            { pathway: "Hypoxia", genes: 41 },
            { pathway: "Complement", genes: "NA" },
        ];
        const option = derive(composedBlock({ series: [{ form: "bar", orientation, encoding: { x: "pathway", y: "genes" } }] }), rows);
        expect(asObj(option[valueAxis]).type).toBe("value");
        const [first] = asArr(asObj(asArr(option.series)[0]).data);
        expect(asObj(first).value).toEqual(bar);
    });

    it("refuses a grid that mixes a horizontal bar with another series", () => {
        const block = composedBlock(
            {
                series: [
                    { form: "bar", orientation: "horizontal", encoding: { x: "set", y: "nes" } },
                    { form: "scatter", encoding: { x: "set", y: "nes" } },
                ],
            },
            { id: "m1" },
        );
        const problem = deriveChartOption(block, nesRows)._unsafeUnwrapErr();
        expect(problem.blockId).toBe("m1");
        expect(problem.detail).toContain("horizontal bar");
        expect(problem.detail).toContain("y axis");
    });

    it("refuses a block that carries an orientation beside a composition", () => {
        // The grammar refuses the pair. A block that reaches the renderer without a parse would otherwise
        // dispatch the composition and drop the orientation in silence.
        const block: ChartBlock = {
            kind: "chart",
            id: "b1",
            binding: { kind: "artifact-table", path: "table.csv", hash: "sha256:00" },
            composition: { series: [{ form: "bar", encoding: { x: "set", y: "nes" } }] },
            orientation: "horizontal",
        };
        const problem = deriveChartOption(block, nesRows)._unsafeUnwrapErr();
        expect(problem.blockId).toBe("b1");
        expect(problem.detail).toContain("orientation");
        expect(problem.detail).toContain("composition");
    });

    it("carries the orientation through the quick path that names its points", () => {
        // A `label` channel routes the quick path through a composition, and the arrangement crosses with it.
        const option = derive(chartBlock("bar", { x: "set", y: "nes", label: "set" }, { orientation: "horizontal" }), nesRows);
        expect(asObj(option.yAxis).type).toBe("category");
        expect(asObj(asArr(asObj(asArr(option.series)[0]).data)[0]).value).toEqual([2.41, "HALLMARK_HYPOXIA"]);
    });

    it("keeps a vertical bar beside another series, because the two share an axis pair", () => {
        const option = derive(
            composedBlock({
                series: [
                    { form: "bar", encoding: { x: "set", y: "nes" } },
                    { form: "scatter", encoding: { x: "set", y: "nes" } },
                ],
            }),
            nesRows,
        );
        expect(asArr(option.series).length).toBe(2);
    });
});

describe("deriveChartOption line", () => {
    it("sorts the series data by x", () => {
        const rows: ChartRow[] = [
            { t: 3, v: 30 },
            { t: 1, v: 10 },
            { t: 2, v: 20 },
        ];
        const option = derive(chartBlock("line", { x: "t", y: "v" }), rows);
        expect(asObj(option.xAxis).type).toBe("value");
        expect(asObj(asArr(option.series)[0]).data).toEqual([
            [1, 10],
            [2, 20],
            [3, 30],
        ]);
    });

    it("infers a category axis on a string column and sorts by code unit", () => {
        const rows: ChartRow[] = [
            { label: "b", v: 2 },
            { label: "a", v: 1 },
            { label: "c", v: 3 },
        ];
        const option = derive(chartBlock("line", { x: "label", y: "v" }), rows);
        const xAxis = asObj(option.xAxis);
        expect(xAxis.type).toBe("category");
        expect(xAxis.data).toEqual(["b", "a", "c"]);
        expect(asObj(asArr(option.series)[0]).data).toEqual([
            ["a", 1],
            ["b", 2],
            ["c", 3],
        ]);
    });
});

describe("deriveChartOption histogram", () => {
    const rows: ChartRow[] = [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }, { n: 6 }, { n: 7 }, { n: 8 }];
    const block = chartBlock("histogram", { x: "n" });

    it("bins with the auto count and gives the exact midpoints", () => {
        // n = 8: Sturges = ceil(log2(8)) + 1 = 4, Freedman-Diaconis = 2, thus 4 bins.
        // The edges are [1, 2.75, 4.5, 6.25, 8], and each bin holds two values.
        const option = derive(block, rows);
        expect(asObj(asArr(option.series)[0]).data).toEqual([
            [1.875, 2],
            [3.625, 2],
            [5.375, 2],
            [7.125, 2],
        ]);
    });

    it("holds 1,000 bins at most, thus one far value cannot fill the memory", () => {
        const far = [...Array.from({ length: 1_000 }, (_, i) => ({ n: i / 1_000 })), { n: 1_000_000 }];

        const counts = asArr(asObj(asArr(derive(block, far).series)[0]).data).map((bin) => Number(asArr(bin)[1]));

        expect(counts).toHaveLength(1_000);
        expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1_001);
    });

    it("refuses a range that is too large for finite bins, and names the column", () => {
        const refused = deriveChartOption(block, [{ n: -1e308 }, { n: 1e308 }])._unsafeUnwrapErr();

        expect(refused.detail).toContain('"n"');
        expect(refused.detail).toContain("too large");
    });

    it("keeps the auto rule for the largest values that it takes", () => {
        const wide = Array.from({ length: 100_000 }, (_, i) => ({ n: i % 2 === 0 ? -5e307 : 5e307 }));

        // The IQR is the whole range, thus Freedman-Diaconis gives 100000^(1/3) / 2, thus 24 bins, and Sturges gives 18.
        expect(asArr(asObj(asArr(derive(block, wide).series)[0]).data)).toHaveLength(24);
    });

    it("gives the same edges on the same rows two times", () => {
        const first = derive(block, rows);
        const second = derive(block, rows);
        expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    });

    it("holds the count ticks a whole count apart, thus no tick carries a fraction", () => {
        // The axis counts rows. `minInterval` is the one static field that bounds a tick, because the
        // option rides as inline JSON and a function formatter cannot cross it.
        expect(asObj(derive(block, rows).yAxis).minInterval).toBe(1);
        expect(asObj(derive(block, []).yAxis).minInterval).toBe(1);
    });

    it("shares the same edges across the groups", () => {
        const groupRows: ChartRow[] = [
            { n: 1, g: "G1" },
            { n: 2, g: "G1" },
            { n: 3, g: "G1" },
            { n: 4, g: "G1" },
            { n: 5, g: "G2" },
            { n: 6, g: "G2" },
            { n: 7, g: "G2" },
            { n: 8, g: "G2" },
        ];
        const option = derive(chartBlock("histogram", { x: "n", group: "g" }), groupRows);
        const series = asArr(option.series);
        const midpoints = (data: unknown): unknown[] => asArr(data).map((point) => asArr(point)[0]);
        const shared = [1.875, 3.625, 5.375, 7.125];
        expect(midpoints(asObj(series[0]).data)).toEqual(shared);
        expect(midpoints(asObj(series[1]).data)).toEqual(shared);
        expect(asObj(series[0]).name).toBe("G1");
        expect(asObj(series[0]).barGap).toBe("-100%");
        expect(asObj(series[0]).data).toEqual([
            [1.875, 2],
            [3.625, 2],
            [5.375, 0],
            [7.125, 0],
        ]);
        expect(asObj(series[1]).data).toEqual([
            [1.875, 0],
            [3.625, 0],
            [5.375, 2],
            [7.125, 2],
        ]);
    });
});

describe("deriveChartOption box", () => {
    const rows: ChartRow[] = [
        { cat: "A", val: 1 },
        { cat: "A", val: 2 },
        { cat: "A", val: 3 },
        { cat: "A", val: 4 },
        { cat: "A", val: 5 },
        { cat: "A", val: 6 },
        { cat: "A", val: 20 },
        { cat: "B", val: 10 },
        { cat: "B", val: 11 },
        { cat: "B", val: 12 },
        { cat: "B", val: 13 },
    ];
    const block = chartBlock("box", { x: "cat", y: "val" });

    it("computes the type-7 five-number summary, and a small category draws its outlier as one of its points", () => {
        const option = derive(block, rows);
        const series = asArr(option.series);
        const boxData = asArr(asObj(series[0]).data);
        // The seven values [1..6, 20] give Q1 = 2.5, median = 4, Q3 = 5.5, whiskers [1, 6], and 20 outlies.
        expect(boxData[0]).toEqual([1, 2.5, 4, 5.5, 6]);
        // A category with four values holds no box, thus it draws its median as a short line on the slot axis.
        expect(boxData[1]).toBe("-");
        // Each category holds 200 values or fewer, thus one point series draws every value, and no outlier mark repeats one.
        expect(series).toHaveLength(3);
        expect(asObj(series[1]).type).toBe("scatter");
        expect(asObj(series[1]).data).toContainEqual([0, 20]);
        expect(asObj(series[2]).xAxisIndex).toBe(1);
        expect(asArr(asObj(asObj(series[2]).markLine).data)).toEqual([[{ coord: [0.8, 11.5] }, { coord: [1.2, 11.5] }]]);
    });

    it("names the category axis from the x column", () => {
        const option = derive(block, rows);
        expect(asObj(asArr(option.xAxis)[0]).data).toEqual(["A", "B"]);
    });
});

describe("deriveChartOption heatmap", () => {
    it("builds a dense grid with a null for the absent pair", () => {
        const rows: ChartRow[] = [
            { r: "A", c: "P", v: 1 },
            { r: "A", c: "Q", v: 2 },
            { r: "B", c: "P", v: 3 },
        ];
        const option = derive(chartBlock("heatmap", { x: "r", y: "c", value: "v" }), rows);
        expect(asObj(asArr(option.series)[0]).data).toEqual([
            [0, 0, 1],
            [0, 1, 2],
            [1, 0, 3],
            [1, 1, null],
        ]);
        const visualMap = asObj(option.visualMap);
        expect(visualMap.min).toBe(1);
        expect(visualMap.max).toBe(3);
    });

    it("refuses a repeated pair", () => {
        const rows: ChartRow[] = [
            { r: "A", c: "P", v: 1 },
            { r: "A", c: "P", v: 5 },
        ];
        const problem = deriveChartOption(chartBlock("heatmap", { x: "r", y: "c", value: "v" }, { id: "hm" }), rows)._unsafeUnwrapErr();
        expect(problem.kind).toBe("invalid-chart-input");
        expect(problem.blockId).toBe("hm");
        expect(problem.detail).toContain("A");
        expect(problem.detail).toContain("P");
    });
});

describe("deriveChartOption pie", () => {
    it("gives one slice per category in first-appearance order", () => {
        const rows: ChartRow[] = [
            { cat: "X", n: 10 },
            { cat: "Y", n: 20 },
            { cat: "Z", n: 30 },
        ];
        const option = derive(chartBlock("pie", { group: "cat", value: "n" }), rows);
        const series = asObj(asArr(option.series)[0]);
        expect(series.type).toBe("pie");
        expect(series.radius).toBe("55%");
        expect(series.data).toEqual([
            { name: "X", value: 10 },
            { name: "Y", value: 20 },
            { name: "Z", value: 30 },
        ]);
    });

    it("refuses a pie with no group, and states that a pie reads no x and names its slices with group", () => {
        const rows: ChartRow[] = [{ strata: "A", n: 10 }];
        const problem = deriveChartOption(chartBlock("pie", { x: "strata", value: "n" }, { id: "pie1" }), rows)._unsafeUnwrapErr();
        expect(problem.detail).toBe(
            'The pie chart reads no "x" and no "y". It names its slices with the "group" column and sizes them with the "value" column. Give a column for the "group" channel.',
        );
    });

    it("refuses a repeated category", () => {
        const rows: ChartRow[] = [
            { cat: "X", n: 10 },
            { cat: "X", n: 5 },
        ];
        const problem = deriveChartOption(chartBlock("pie", { group: "cat", value: "n" }, { id: "pie1" }), rows)._unsafeUnwrapErr();
        expect(problem.kind).toBe("invalid-chart-input");
        expect(problem.detail).toContain("X");
    });
});

describe("deriveChartOption refusals", () => {
    it("names the missing demanded column in the detail", () => {
        const rows: ChartRow[] = [{ gene: "TP53", value: 5 }];
        const problem = deriveChartOption(chartBlock("bar", { x: "gene", y: "count" }, { id: "bar1" }), rows)._unsafeUnwrapErr();
        expect(problem.kind).toBe("invalid-chart-input");
        expect(problem.blockId).toBe("bar1");
        expect(problem.detail).toContain("count");
    });

    it("renders a zero-row chart with an empty data list", () => {
        const option = derive(chartBlock("bar", { x: "day", y: "count" }), [], ["day", "count"]);
        expect(asObj(asArr(option.series)[0]).data).toEqual([]);
    });
});

describe("the axis name placement", () => {
    /**
     * Each chart type that names its x axis, with the rows and the encoding that give it a name. A category
     * axis shows a declared title alone, thus each such entry declares the label of its x column.
     */
    const namedX: Array<{ chartType: ChartType; encoding: Encoding; rows: ChartRow[]; labels?: Labels }> = [
        { chartType: "bar", encoding: { x: "day", y: "count" }, rows: [{ day: "Mon", count: 1 }], labels: { day: "Weekday" } },
        { chartType: "line", encoding: { x: "t", y: "v" }, rows: [{ t: 1, v: 2 }] },
        { chartType: "scatter", encoding: { x: "t", y: "v" }, rows: [{ t: 1, v: 2 }] },
        { chartType: "box", encoding: { x: "cat", y: "val" }, rows: [{ cat: "A", val: 1 }], labels: { cat: "Arm" } },
        { chartType: "heatmap", encoding: { x: "r", y: "c", value: "v" }, rows: [{ r: "A", c: "P", v: 1 }], labels: { r: "Sample" } },
        { chartType: "histogram", encoding: { x: "n" }, rows: [{ n: 1 }, { n: 2 }] },
    ];

    /** The ECharts default `nameGap`. A centered name at this gap sits on top of the axis labels. */
    const DEFAULT_NAME_GAP = 15;

    for (const entry of namedX) {
        it(`centers the x axis name of a ${entry.chartType} chart under its axis`, () => {
            const derived = derive(chartBlock(entry.chartType, entry.encoding, { labels: entry.labels }), entry.rows).xAxis;
            // A box of a thin category adds the hidden slot axis after its category axis.
            const xAxis = asObj(Array.isArray(derived) ? derived[0] : derived);
            const column = textOf(entry.encoding.x);
            expect(xAxis.name).toBe(entry.labels?.[column] ?? column);
            // The ECharts default `nameLocation` of `"end"` puts the name at the right end of the axis, past
            // the right grid margin that the shared normalizer sets. The panel then clips the name. The
            // assertion also proves that the normalizer carries both fields through untouched.
            expect(xAxis.nameLocation).toBe("middle");
            expect(typeof xAxis.nameGap).toBe("number");
            expect(optionNumber(xAxis.nameGap)).toBeGreaterThan(DEFAULT_NAME_GAP);
        });
    }

    /** Each chart type whose y axis draws values, with the rows and the encoding that give it a title. */
    const valueY: Array<{ chartType: ChartType; encoding: Encoding; rows: ChartRow[] }> = [
        { chartType: "bar", encoding: { x: "day", y: "count" }, rows: [{ day: "Mon", count: 1 }] },
        { chartType: "line", encoding: { x: "t", y: "v" }, rows: [{ t: 1, v: 2 }] },
        { chartType: "scatter", encoding: { x: "t", y: "v" }, rows: [{ t: 1, v: 2 }] },
        { chartType: "box", encoding: { x: "cat", y: "val" }, rows: [{ cat: "A", val: 1 }] },
        { chartType: "violin", encoding: { x: "cat", y: "val" }, rows: [{ cat: "A", val: 1 }] },
        { chartType: "histogram", encoding: { x: "n" }, rows: [{ n: 1 }, { n: 2 }] },
    ];

    for (const entry of valueY) {
        it(`turns the y title of a ${entry.chartType} chart upright in the middle beside its axis`, () => {
            const yAxis = asObj(derive(chartBlock(entry.chartType, entry.encoding), entry.rows).yAxis);
            expect(typeof yAxis.name).toBe("string");
            expect(yAxis.nameLocation).toBe("middle");
            expect(yAxis.nameRotate).toBe(90);
            expect(typeof yAxis.nameGap).toBe("number");
        });
    }

    it("turns the y title of a composition upright, and a declared axes title takes the same place", () => {
        const option = derive(composedBlock({ series: [{ form: "line", encoding: { x: "t", y: "v" } }], axes: { y: { title: "Signal" } } }), [{ t: 1, v: 2 }]);
        expect(asObj(option.yAxis)).toMatchObject({ name: "Signal", nameLocation: "middle", nameRotate: 90 });
    });

    it("shows no raw column name on a category axis, and shows a declared label or axes title there", () => {
        const rows: ChartRow[] = [{ cluster: "B cells", n: 3 }];
        const bare = derive(chartBlock("bar", { x: "cluster", y: "n" }), rows);
        expect("name" in asObj(bare.xAxis)).toBe(false);
        const labeled = derive(chartBlock("bar", { x: "cluster", y: "n" }, { labels: { cluster: "Cell type" } }), rows);
        expect(asObj(labeled.xAxis).name).toBe("Cell type");
        const titled = derive(composedBlock({ series: [{ form: "bar", encoding: { x: "cluster", y: "n" } }], axes: { x: { title: "Cluster" } } }), rows);
        expect(asObj(titled.xAxis).name).toBe("Cluster");
        const untitled = derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "cluster", y: "n" } }] }), rows);
        expect(asObj(untitled.xAxis).type).toBe("category");
        expect("name" in asObj(untitled.xAxis)).toBe(false);
    });

    it("hides the raw names on both category axes of a heatmap", () => {
        const option = derive(chartBlock("heatmap", { x: "sample", y: "gene", value: "z" }), [{ sample: "S1", gene: "TP53", z: 1.2 }]);
        expect("name" in asObj(option.xAxis)).toBe(false);
        expect("name" in asObj(option.yAxis)).toBe(false);
    });
});

describe("the composition derivation", () => {
    const rows: ChartRow[] = [
        { t: 1, hi: 5, lo: 2, arm: "A", gene: "CA9" },
        { t: 2, hi: 7, lo: 3, arm: "A", gene: "TP53" },
        { t: 1, hi: 4, lo: 1, arm: "B", gene: "VEGFA" },
    ];

    it("gives one runtime series for each declared series", () => {
        const option = derive(
            composedBlock({
                series: [
                    { form: "line", encoding: { x: "t", y: "hi" }, name: "Upper" },
                    { form: "bar", encoding: { x: "t", y: "lo" }, name: "Lower" },
                ],
            }),
            rows,
        );
        const series = asArr(option.series);
        expect(series.length).toBe(2);
        expect(asObj(series[0]).type).toBe("line");
        expect(asObj(series[0]).name).toBe("Upper");
        expect(asObj(series[1]).type).toBe("bar");
        expect(asObj(series[1]).name).toBe("Lower");
    });

    it("gives one runtime series for each group value, in first-appearance order", () => {
        const option = derive(composedBlock({ series: [{ form: "step", encoding: { x: "t", y: "hi", group: "arm" } }] }), rows);
        const series = asArr(option.series);
        expect(series.map((entry) => asObj(entry).name)).toEqual(["A", "B"]);
        expect(asObj(series[0]).data).toEqual([
            [1, 5],
            [2, 7],
        ]);
    });

    it("emits the step flag for a step series", () => {
        const series = asObj(asArr(derive(composedBlock({ series: [{ form: "step", encoding: { x: "t", y: "hi" } }] }), rows).series)[0]);
        expect(series.type).toBe("line");
        expect(series.step).toBe("end");
    });

    it("sorts a line by x, and keeps the row order of a bar", () => {
        const unsorted: ChartRow[] = [
            { t: 3, v: 30 },
            { t: 1, v: 10 },
            { t: 2, v: 20 },
        ];
        const line = derive(composedBlock({ series: [{ form: "line", encoding: { x: "t", y: "v" } }] }), unsorted);
        const bar = derive(composedBlock({ series: [{ form: "bar", encoding: { x: "t", y: "v" } }] }), unsorted);
        expect(asObj(asArr(line.series)[0]).data).toEqual([
            [1, 10],
            [2, 20],
            [3, 30],
        ]);
        // The category of a bar is the text of its cell, because the chart runtime reads a number there as a place.
        expect(pairsOf(asObj(asArr(bar.series)[0]).data)).toEqual([
            ["3", 30],
            ["1", 10],
            ["2", 20],
        ]);
    });

    it("names the axes from the channels, and takes a declared title and scale", () => {
        const bare = derive(composedBlock({ series: [{ form: "line", encoding: { x: "t", y: "hi" } }] }), rows);
        expect(asObj(bare.xAxis).name).toBe("t");
        expect(asObj(bare.yAxis).name).toBe("hi");
        // A series with no declared name and no group falls back to its y channel, thus it agrees with the axis.
        expect(asObj(asArr(bare.series)[0]).name).toBe("hi");

        const titled = derive(
            composedBlock({
                series: [{ form: "line", encoding: { x: "t", y: "hi" } }],
                axes: { x: { title: "Months" }, y: { title: "Level", scale: "log" } },
            }),
            rows,
        );
        expect(asObj(titled.xAxis).name).toBe("Months");
        expect(asObj(titled.yAxis).name).toBe("Level");
        expect(asObj(titled.yAxis).type).toBe("log");
    });

    it("refuses a series channel that names a column no row holds", () => {
        const block = composedBlock({ series: [{ form: "line", encoding: { x: "t", y: "invented" } }] }, { id: "cx" });
        const problem = deriveChartOption(block, rows)._unsafeUnwrapErr();
        expect(problem.kind).toBe("invalid-chart-input");
        expect(problem.blockId).toBe("cx");
        expect(problem.detail).toContain("invented");
    });

    it("gives the larger hit radius to a dense scatter", () => {
        const sparse: ChartRow[] = Array.from({ length: 10 }, (_entry, index) => ({ t: index, v: index }));
        const dense: ChartRow[] = Array.from({ length: 2001 }, (_entry, index) => ({ t: index, v: index }));
        const block = composedBlock({ series: [{ form: "scatter", encoding: { x: "t", y: "v" } }] });
        expect("symbolSize" in asObj(asArr(derive(block, sparse).series)[0])).toBe(false);
        expect(asObj(asArr(derive(block, dense).series)[0]).symbolSize).toBe(SCATTER_HOVER_SYMBOL_SIZE);
    });
});

describe("the composition transforms", () => {
    it("transforms each row, and drops the point that the transform cannot take", () => {
        const rows: ChartRow[] = [
            { gene: "A", p: 0.01 },
            { gene: "B", p: 0 },
            { gene: "C", p: -1 },
            { gene: "D", p: "not a number" },
        ];
        const option = derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "gene", y: { column: "p", transform: "neg_log10" } } }] }), rows);
        expect(asObj(asArr(option.series)[0]).data).toEqual([["A", 2]]);
        // The axis carries the transform, thus it never names the untransformed column.
        expect(asObj(option.yAxis).name).toBe("neg_log10(p)");
    });

    it("takes the absolute value of each cell", () => {
        const rows: ChartRow[] = [
            { g: "A", v: -3 },
            { g: "B", v: 4 },
        ];
        const option = derive(composedBlock({ series: [{ form: "bar", encoding: { x: "g", y: { column: "v", transform: "abs" } } }] }), rows);
        expect(pairsOf(asObj(asArr(option.series)[0]).data)).toEqual([
            ["A", 3],
            ["B", 4],
        ]);
    });

    it("ranks a column upward, and a tie shares its place", () => {
        const rows: ChartRow[] = [
            { g: "a", v: 30 },
            { g: "b", v: 10 },
            { g: "c", v: 20 },
            { g: "d", v: 20 },
        ];
        const option = derive(composedBlock({ series: [{ form: "bar", encoding: { x: "g", y: { column: "v", transform: "rank" } } }] }), rows);
        // The two ties both take the place 2, thus the next value takes the place 4.
        expect(pairsOf(asObj(asArr(option.series)[0]).data)).toEqual([
            ["a", 4],
            ["b", 1],
            ["c", 2],
            ["d", 2],
        ]);
    });

    it("derives the same bytes two times over the same rows", () => {
        const rows: ChartRow[] = [
            { g: "a", v: 20 },
            { g: "b", v: 20 },
            { g: "c", v: 5 },
        ];
        const block = composedBlock({
            series: [{ form: "scatter", encoding: { x: { column: "v", transform: "rank" }, y: { column: "v", transform: "log10" }, label: "g" } }],
            annotations: [{ kind: "point-labels", column: "v", order: "desc", n: 2 }],
        });
        expect(JSON.stringify(derive(block, rows))).toBe(JSON.stringify(derive(block, rows)));
    });
});

describe("the declared column labels", () => {
    const rows: ChartRow[] = [
        { day: "Mon", count: 5 },
        { day: "Tue", count: 7 },
    ];

    it("names each axis of a quick path with the declared label of its column", () => {
        const block = chartBlock("bar", { x: "day", y: "count" }, { labels: { day: "Day of the week", count: "Cells counted" } });
        const option = derive(block, rows);
        expect(asObj(option.xAxis).name).toBe("Day of the week");
        expect(asObj(option.yAxis).name).toBe("Cells counted");
    });

    it("keeps the raw column name on a value axis whose column declares no label, and no name on a category axis", () => {
        const option = derive(chartBlock("scatter", { x: "day", y: "count" }, { labels: { count: "Cells counted" } }), rows);
        expect(asObj(option.xAxis).type).toBe("category");
        expect("name" in asObj(option.xAxis)).toBe(false);
        expect(asObj(option.yAxis).name).toBe("Cells counted");
        const numeric = derive(chartBlock("scatter", { x: "count", y: "count" }, { labels: {} }), rows);
        expect(asObj(numeric.xAxis).name).toBe("count");
    });

    it("names a composition axis with the declared label", () => {
        const block = composedBlock({ series: [{ form: "line", encoding: { x: "day", y: "count" } }] }, { labels: { count: "Cells counted" } });
        expect(asObj(derive(block, rows).yAxis).name).toBe("Cells counted");
    });

    it("keeps the declared axis title over the declared label, because the title names this one axis", () => {
        const block = composedBlock(
            { series: [{ form: "line", encoding: { x: "day", y: "count" } }], axes: { y: { title: "Cells per well" } } },
            { labels: { count: "Cells counted" } },
        );
        expect(asObj(derive(block, rows).yAxis).name).toBe("Cells per well");
    });

    it("titles a transformed axis with the declared label of its source column inside the transform", () => {
        const transformed: ChartRow[] = [
            { gene: "A", p: 0.01 },
            { gene: "B", p: 0.1 },
        ];
        const block = composedBlock(
            { series: [{ form: "scatter", encoding: { x: "gene", y: { column: "p", transform: "neg_log10" } } }] },
            { labels: { p: "Adjusted p-value" } },
        );
        // The axis states the plotted quantity, and the plotted quantity is the transform of the labeled column.
        expect(asObj(derive(block, transformed).yAxis).name).toBe("−log10(Adjusted p-value)");
    });

    it("names the series fallback with the declared label, thus the series and the axis agree", () => {
        const block = composedBlock({ series: [{ form: "line", encoding: { x: "day", y: "count" } }] }, { labels: { count: "Cells counted" } });
        const option = derive(block, rows);
        expect(asObj(asArr(option.series)[0]).name).toBe("Cells counted");
        expect(asObj(option.yAxis).name).toBe("Cells counted");
    });

    it("names the histogram axis with the declared label of its column", () => {
        const counts: ChartRow[] = [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }];
        const xAxis = asObj(derive(chartBlock("histogram", { x: "n" }, { labels: { n: "Reads per cell" } }), counts).xAxis);
        expect(xAxis.name).toBe("Reads per cell");
        expect(xAxis.nameLocation).toBe("middle");
    });

    it("names the histogram axis with the raw column of a column that declares no label, because a value axis names its quantity", () => {
        const counts: ChartRow[] = [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }];
        const named = { type: "value", scale: true, name: "n", nameLocation: "middle", nameGap: 34, axisLabel: { interval: 0 } };
        expect(JSON.stringify(derive(chartBlock("histogram", { x: "n" }), counts).xAxis)).toBe(JSON.stringify(named));
        // A zero-row histogram takes the same axis, thus the empty container states the same quantity.
        expect(JSON.stringify(derive(chartBlock("histogram", { x: "n" }), [], ["n"]).xAxis)).toBe(JSON.stringify(named));
    });

    it("ignores a label that names no column, thus the derivation gives the same bytes", () => {
        const plain = derive(chartBlock("bar", { x: "day", y: "count" }), rows);
        const stray = derive(chartBlock("bar", { x: "day", y: "count" }, { labels: { absent: "Absent column" } }), rows);
        expect(JSON.stringify(stray)).toBe(JSON.stringify(plain));
    });
});

describe("the composition tooltip and the point names", () => {
    const rows: ChartRow[] = [
        { gene: "CA9", lfc: 2.94, padj: 0.001 },
        { gene: "TP53", lfc: -2.41, padj: 0.02 },
    ];

    it("puts the label on each data item, and gives a static template formatter", () => {
        const option = derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "lfc", y: "padj", label: "gene" } }] }), rows);
        expect(asObj(asArr(option.series)[0]).data).toEqual([
            { value: [2.94, 0.001], name: "CA9" },
            { value: [-2.41, 0.02], name: "TP53" },
        ]);
        const tooltip = asObj(option.tooltip);
        expect(tooltip.trigger).toBe("item");
        expect(typeof tooltip.formatter).toBe("string");
        expect(tooltip.formatter).toBe("{b}<br/>{a}: {c}");
    });

    it("gives the plain template when no point carries a name", () => {
        const option = derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "lfc", y: "padj" } }] }), rows);
        expect(asObj(option.tooltip).formatter).toBe("{a}: {c}");
    });

    it("routes a quick-path scatter with a label through the composition", () => {
        const option = derive(chartBlock("scatter", { x: "lfc", y: "padj", label: "gene" }), rows);
        expect(asObj(asArr(option.series)[0]).data).toEqual([
            { value: [2.94, 0.001], name: "CA9" },
            { value: [-2.41, 0.02], name: "TP53" },
        ]);
        expect(asObj(option.tooltip).formatter).toBe("{b}<br/>{a}: {c}");
    });

    it("draws a labeled bar on the axis and the gap of the base bar rule", () => {
        const barRows: ChartRow[] = [
            { day: "Mon", count: 5 },
            { day: "Tue", count: 7 },
        ];
        const base = derive(chartBlock("bar", { x: "day", y: "count" }), barRows);
        const labeled = derive(chartBlock("bar", { x: "day", y: "count", label: "day" }), barRows);
        expect(labeled.xAxis).toEqual(base.xAxis);
        expect(asObj(asArr(labeled.series)[0]).barGap).toBe(asObj(asArr(base.series)[0]).barGap);
    });

    it("refuses a label on a chart that draws no point for one row", () => {
        const problem = deriveChartOption(chartBlock("histogram", { x: "lfc", label: "gene" }, { id: "h1" }), rows)._unsafeUnwrapErr();
        expect(problem.detail).toContain("label");
    });
});

describe("the composition annotations", () => {
    const rows: ChartRow[] = [
        { gene: "CA9", lfc: 2.94, score: 9 },
        { gene: "TP53", lfc: -2.41, score: 5 },
        { gene: "VEGFA", lfc: 1.1, score: 7 },
    ];

    it("puts a reference line and a reference band on the first series as static mark data", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "score" } }],
                annotations: [
                    { kind: "reference-line", axis: "y", value: 6, label: "cut" },
                    { kind: "reference-band", axis: "x", from: -1, to: 1 },
                ],
            }),
            rows,
        );
        const series = asObj(asArr(option.series)[0]);
        expect(asObj(series.markLine).silent).toBe(true);
        // A guide is a thin gray dash, and its label sits inside the plot at the far end of the line.
        expect(asObj(series.markLine).lineStyle).toEqual({ color: GUIDE_LINE_COLOR, width: 1, type: "dashed" });
        expect(asArr(asObj(series.markLine).data)).toEqual([{ yAxis: 6, label: { show: true, position: "insideEndTop", formatter: "cut", color: CHART_INK } }]);
        // A vertical band labels at its inside bottom edge, thus the text sits at the axis and not on the title.
        expect(asArr(asObj(series.markArea).data)).toEqual([[{ xAxis: -1, label: { position: "insideBottom" } }, { xAxis: 1 }]]);
    });

    it("names the declared top-N subset alone, and no other point", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "score", label: "gene" } }],
                annotations: [{ kind: "point-labels", column: "score", order: "desc", n: 1 }],
            }),
            rows,
        );
        const data = asArr(asObj(asArr(option.series)[0]).data);
        expect(data[0]).toEqual({ value: [2.94, 9], name: "CA9", label: { show: true, formatter: "{b}" } });
        expect(data[1]).toEqual({ value: [-2.41, 5], name: "TP53" });
        expect(data[2]).toEqual({ value: [1.1, 7], name: "VEGFA" });
    });

    it("names a marked point after the x cell when the series carries no label channel", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "gene", y: "score" } }],
                annotations: [{ kind: "point-labels", column: "score", order: "asc", n: 1 }],
            }),
            rows,
        );
        const data = asArr(asObj(asArr(option.series)[0]).data);
        expect(data[1]).toEqual({ value: ["TP53", 5], name: "TP53", label: { show: true, formatter: "{b}" } });
        expect(data[0]).toEqual(["CA9", 9]);
    });

    it("carries no function text into the option", () => {
        const json = JSON.stringify(
            derive(
                composedBlock({
                    series: [{ form: "scatter", encoding: { x: "lfc", y: "score", label: "gene" } }],
                    annotations: [
                        { kind: "reference-line", axis: "y", value: 6 },
                        { kind: "point-labels", column: "score", order: "asc", n: 2 },
                    ],
                }),
                rows,
            ),
        );
        expect(json).not.toContain("function");
        expect(json).not.toContain("=>");
    });

    it("marks the smallest cell of a text p-value column", () => {
        const textRows: ChartRow[] = [
            { gene: "A", lfc: 1, p: "1e-3" },
            { gene: "B", lfc: 2, p: "9e-9" },
            { gene: "C", lfc: 3, p: "2e-4" },
        ];
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "lfc", label: "gene" } }],
                annotations: [{ kind: "point-labels", column: "p", order: "asc", n: 1 }],
            }),
            textRows,
        );
        // A code-unit order would put "1e-3" first, which is the largest of the three p-values.
        const data = asArr(asObj(asArr(option.series)[0]).data);
        expect(asObj(data[1]).label).toEqual({ show: true, formatter: "{b}" });
        expect("label" in asObj(data[0])).toBe(false);
        expect("label" in asObj(data[2])).toBe(false);
    });

    it("refuses a rank column that no row holds", () => {
        const block = composedBlock(
            {
                series: [{ form: "scatter", encoding: { x: "lfc", y: "score" } }],
                annotations: [{ kind: "point-labels", column: "invented", order: "asc", n: 2 }],
            },
            { id: "cp" },
        );
        expect(deriveChartOption(block, rows)._unsafeUnwrapErr().detail).toContain("invented");
    });
});

describe("the area band", () => {
    const rows: ChartRow[] = [
        { t: 1, lo: 2, hi: 5 },
        { t: 2, lo: 3, hi: 7 },
    ];

    it("gives the two stacked series that draw the band between the two columns", () => {
        const option = derive(composedBlock({ series: [{ form: "area", encoding: { x: "t", y: "hi", y0: "lo" } }] }), rows);
        const series = asArr(option.series);
        expect(series.length).toBe(2);
        // The runtime stacks the band. Thus the lower series carries the `y0` column, and the sum of the
        // two series at each x is the `y` column.
        expect(asObj(series[0]).data).toEqual([
            [1, 2],
            [2, 3],
        ]);
        expect(asObj(series[1]).data).toEqual([
            [1, 3],
            [2, 4],
        ]);
        expect(asObj(series[0]).stack).toBe(asObj(series[1]).stack);
        expect(asObj(asObj(series[1]).areaStyle).opacity).toBe(0.25);
    });

    it("refuses a band whose lower bound is over its upper bound", () => {
        const inverted: ChartRow[] = [
            { t: 1, lo: 2, hi: 5 },
            { t: 2, lo: 7, hi: 3 },
        ];
        const block = composedBlock({ series: [{ form: "area", encoding: { x: "t", y: "hi", y0: "lo" } }] }, { id: "cb" });
        const problem = deriveChartOption(block, inverted)._unsafeUnwrapErr();
        expect(problem.kind).toBe("invalid-chart-input");
        expect(problem.blockId).toBe("cb");
        expect(problem.detail).toContain("hi");
        expect(problem.detail).toContain("lo");
    });

    it("draws a plain filled line for an area series with no lower bound", () => {
        const option = derive(composedBlock({ series: [{ form: "area", encoding: { x: "t", y: "hi" } }] }), rows);
        const series = asArr(option.series);
        expect(series.length).toBe(1);
        expect(asObj(series[0]).areaStyle).toEqual({});
    });
});

describe("the preset expansion", () => {
    const rows: ChartRow[] = [
        { gene: "CA9", lfc: 2.94, p: 0.001, position: 10, chrom: "1", mean: 40, time: 1, survival: 0.9, arm: "A" },
        { gene: "TP53", lfc: -2.41, p: 0.5, position: 20, chrom: "2", mean: 60, time: 2, survival: 0.7, arm: "B" },
    ];

    it("derives a volcano as a scatter over the effect and the transformed p, with the guide lines", () => {
        const option = derive(chartBlock("volcano", { x: "lfc", y: "p", label: "gene" }), rows);
        // The classification splits the rows, and the up category holds the one significant row. The row is
        // among the most significant signal rows, thus its name draws in the series of the point names.
        const up = asObj(asArr(option.series)[1]);
        expect(up.type).toBe("scatter");
        expect(asArr(up.data)[0]).toEqual({ value: [2.94, 3], name: "CA9" });
        const names = asObj(asArr(option.series).at(-1));
        expect([names.name, asArr(names.data).map((item) => asObj(item).name)]).toEqual([POINT_NAMES, ["CA9"]]);
        // The guide lines ride their own silent series, thus hiding the first legend entry keeps them visible.
        const guides = asArr(option.series)
            .map(asObj)
            .find((entry) => entry.id === GUIDE_CARRIER_ID);
        if (guides === undefined) throw new Error("expected a guide carrier series");
        expect(asArr(asObj(guides.markLine).data)).toEqual([
            {
                yAxis: -Math.log10(VOLCANO_P_THRESHOLD),
                label: { show: true, position: "insideEndTop", formatter: `p ${VOLCANO_P_THRESHOLD}`, color: CHART_INK },
            },
            // An effect guide carries no text, thus it shows no label and no bare constant covers a tick.
            { xAxis: -VOLCANO_EFFECT_THRESHOLD, label: { show: false } },
            { xAxis: VOLCANO_EFFECT_THRESHOLD, label: { show: false } },
        ]);
        // The preset knows its own quantities, thus each axis reads them in words.
        expect(asObj(option.xAxis).name).toBe("log2 fold change");
        expect(asObj(option.yAxis).name).toBe("−log10(p)");
    });

    it("gives no semantic x title to a preset channel that carries a transform", () => {
        const option = derive(chartBlock("volcano", { x: { column: "lfc", transform: "abs" }, y: "p" }), rows);
        // The channel plots the absolute effect, thus the log2 title would state the wrong quantity.
        expect(asObj(option.xAxis).name).toBe("abs(lfc)");
    });

    it("orders the survival steps by the number of a text time column", () => {
        const timeRows: ChartRow[] = [
            { time: "2", survival: "0.8" },
            { time: "10", survival: "0.5" },
            { time: "1", survival: "0.9" },
            { time: "11", survival: "0.4" },
        ];
        const option = derive(chartBlock("km", { x: "time", y: "survival" }), timeRows);
        // A CSV gives each cell as text. A code-unit order would put "10" between "1" and "2".
        expect(asObj(asArr(option.series)[0]).data).toEqual([
            [0, 1],
            [1, 0.9],
            [2, 0.8],
            [10, 0.5],
            [11, 0.4],
        ]);
    });

    it("derives a manhattan with the genome-wide and the suggestive guide lines and one series per chromosome", () => {
        const option = derive(chartBlock("manhattan", { x: "position", y: "p", group: "chrom" }), rows);
        const series = asArr(option.series);
        const guideSeries = series.map(asObj).find((entry) => entry.id === GUIDE_CARRIER_ID);
        if (guideSeries === undefined) throw new Error("expected a guide carrier series");
        // The chromosome names ride one series after the points, and the silent guide carrier has no name.
        expect(series.filter((entry) => asObj(entry).id !== GUIDE_CARRIER_ID).map((entry) => asObj(entry).name)).toEqual(["1", "2", "Chromosome names"]);
        expect(asArr(asObj(guideSeries.markLine).data)).toEqual([
            // The genome-wide label sits under its line, clear of the lead names above it.
            { yAxis: -Math.log10(MANHATTAN_P_THRESHOLD), label: { show: true, position: "insideEndTop", formatter: "p 5e-8", color: CHART_INK } },
            { yAxis: 5, label: { show: false } },
        ]);
    });

    it("derives an MA plot with the baseline guide line", () => {
        const option = derive(chartBlock("ma", { x: "mean", y: "lfc" }), rows);
        const series = asObj(asArr(option.series)[0]);
        expect(series.type).toBe("scatter");
        expect(asArr(series.data)).toEqual([
            [40, 2.94],
            [60, -2.41],
        ]);
        expect(asArr(asObj(series.markLine).data)).toEqual([{ yAxis: 0, label: { show: false } }]);
    });

    it("names the missing demanded channel of a preset", () => {
        const problem = deriveChartOption(chartBlock("volcano", { x: "lfc" }, { id: "v1" }), rows)._unsafeUnwrapErr();
        expect(problem.detail).toContain("volcano");
        expect(problem.detail).toContain("y");
    });
});

describe("the volcano classification", () => {
    /** One row for each of the three categories, plus one row that sits on each guide. */
    const rows: ChartRow[] = [
        { gene: "CA9", lfc: 2.94, p: 0.001 },
        { gene: "TP53", lfc: -2.41, p: 0.002 },
        { gene: "ACTB", lfc: 0.1, p: 0.9 },
        { gene: "BIGP", lfc: 3.5, p: 0.4 },
        { gene: "ONLINE", lfc: 1, p: 0.05 },
    ];

    it("gives three series, and it mutes the null series alone", () => {
        const series = asArr(derive(chartBlock("volcano", { x: "lfc", y: "p", label: "gene" }), rows).series);
        expect(series.filter((entry) => asObj(entry).id !== GUIDE_CARRIER_ID).map((entry) => asObj(entry).name)).toEqual([
            "Down (1)",
            "Up (1)",
            "Below a threshold (3)",
            POINT_NAMES,
        ]);
        expect(asObj(asObj(series[0]).itemStyle).color).toBe(CHART_PALETTE[0]);
        expect(asObj(asObj(series[1]).itemStyle).color).toBe(CHART_PALETTE[1]);
        expect(asObj(asObj(series[2]).itemStyle).color).toBe(MUTED_CHART_COLOR);
    });

    it("classifies each row against the guide pair, and a point on a guide states no finding", () => {
        const series = asArr(derive(chartBlock("volcano", { x: "lfc", y: "p", label: "gene" }), rows).series);
        const names = (entry: unknown): unknown[] => asArr(asObj(entry).data).map((point) => asObj(point).name);
        expect(names(series[0])).toEqual(["TP53"]);
        expect(names(series[1])).toEqual(["CA9"]);
        // `ACTB` fails both cuts, `BIGP` fails the p cut, and `ONLINE` sits on both guides.
        expect(names(series[2])).toEqual(["ACTB", "BIGP", "ONLINE"]);
    });

    it("moves the guide and the split together when the block declares the thresholds", () => {
        const block: ChartBlock = { ...chartBlock("volcano", { x: "lfc", y: "p", label: "gene" }), thresholds: { significance: 0.5, effect: 3 } };
        const option = derive(block, rows);
        const series = asArr(option.series);
        const names = (entry: unknown): unknown[] => asArr(asObj(entry).data).map((point) => asObj(point).name);
        // The wider cuts take `BIGP` into the up category, and they leave `CA9` under the effect cut.
        expect(names(series[1])).toEqual(["BIGP"]);
        expect(names(series[0])).toEqual([]);
        expect(names(series[2])).toEqual(["CA9", "TP53", "ACTB", "ONLINE"]);
        // The guides ride their own silent series, so hiding the first legend series keeps them drawn.
        const guides = series.map(asObj).find((entry) => entry.id === GUIDE_CARRIER_ID);
        if (guides === undefined) throw new Error("expected a guide carrier series");
        expect(asArr(asObj(guides.markLine).data)).toEqual([
            { yAxis: -Math.log10(0.5), label: { show: true, position: "insideEndTop", formatter: "p 0.5", color: CHART_INK } },
            { xAxis: -3, label: { show: false } },
            { xAxis: 3, label: { show: false } },
        ]);
    });

    it("keeps the guides off an empty classified series", () => {
        const block: ChartBlock = { ...chartBlock("volcano", { x: "lfc", y: "p" }), thresholds: { significance: 0.5, effect: 3 } };
        const series = asArr(derive(block, rows).series);
        // The guides ride their own silent series rather than a legend-toggleable category series.
        const guides = series.map(asObj).find((entry) => entry.id === GUIDE_CARRIER_ID);
        if (guides === undefined) throw new Error("expected a guide carrier series");
        expect("markLine" in asObj(series[0])).toBe(false);
        expect("markLine" in asObj(series[1])).toBe(false);
        expect(asArr(asObj(guides.markLine).data).length).toBe(3);
    });

    it("refuses a thresholds member beside a chart type that reads none", () => {
        const block: ChartBlock = { ...chartBlock("bar", { x: "gene", y: "lfc" }, { id: "t1" }), thresholds: { significance: 0.05, effect: 1 } };
        const problem = deriveChartOption(block, rows)._unsafeUnwrapErr();
        expect(problem.blockId).toBe("t1");
        expect(problem.detail).toContain("bar");
        expect(problem.detail).toContain("thresholds");
    });

    it("refuses a thresholds member beside a composition", () => {
        const block: ChartBlock = {
            ...composedBlock({ series: [{ form: "scatter", encoding: { x: "lfc", y: "p" } }] }, { id: "t2" }),
            thresholds: { significance: 0.05, effect: 1 },
        };
        const problem = deriveChartOption(block, rows)._unsafeUnwrapErr();
        expect(problem.blockId).toBe("t2");
        expect(problem.detail).toContain("thresholds");
    });

    it("derives the same bytes two times", () => {
        const block = chartBlock("volcano", { x: "lfc", y: "p", label: "gene" });
        expect(JSON.stringify(derive(block, rows))).toBe(JSON.stringify(derive(block, rows)));
    });
});

describe("the point labels across a series split", () => {
    /** Six rows over two groups. The rank column orders them, and the two groups interleave. */
    const rows: ChartRow[] = [
        { gene: "A", lfc: 2.9, score: 9, arm: "one" },
        { gene: "B", lfc: -2.4, score: 8, arm: "two" },
        { gene: "C", lfc: 1.1, score: 7, arm: "one" },
        { gene: "D", lfc: -1.2, score: 6, arm: "two" },
        { gene: "E", lfc: 0.4, score: 5, arm: "one" },
        { gene: "F", lfc: -0.3, score: 4, arm: "two" },
    ];

    /** The names of the labeled points of one option, series by series. */
    function labeledNames(option: EchartOption): string[] {
        const names: string[] = [];
        for (const entry of asArr(option.series)) {
            for (const point of asArr(asObj(entry).data)) {
                const record = parseUnknownRecord(point);
                if (record !== undefined && "label" in record) names.push(textOf(record.name));
            }
        }
        return names;
    }

    it("carries each flagged row into the series that holds it, and the count lands on the declared count", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "score", group: "arm", label: "gene" } }],
                annotations: [{ kind: "point-labels", column: "score", order: "desc", n: 3 }],
            }),
            rows,
        );
        const series = asArr(option.series);
        expect(series.map((entry) => asObj(entry).name)).toEqual(["one", "two"]);
        // `A` and `C` sit in the first series, and `B` sits in the second one.
        expect(labeledNames(option)).toEqual(["A", "C", "B"]);
        expect(labeledNames(option).length).toBe(3);
    });

    it("ranks the rows that a series draws, thus a dropped row spends no place", () => {
        // A stored zero in a p column takes no logarithm, thus its point drops. The rank of a naive rule
        // would spend every place on such a row, and the plot would then show no label at all.
        const zeroed: ChartRow[] = [
            { gene: "Z1", lfc: 2, p: 0 },
            { gene: "Z2", lfc: 3, p: 0 },
            { gene: "S1", lfc: 1.5, p: 0.0001 },
            { gene: "S2", lfc: 1.4, p: 0.001 },
        ];
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: { column: "p", transform: "neg_log10" }, label: "gene" } }],
                annotations: [{ kind: "point-labels", column: "p", order: "asc", n: 2 }],
            }),
            zeroed,
        );
        expect(labeledNames(option)).toEqual(["S1", "S2"]);
    });
});

describe("the scatter symbol ladder", () => {
    /** One scatter composition over `count` rows. */
    function scatterOf(count: number): EchartOption {
        const rows: ChartRow[] = Array.from({ length: count }, (_entry, index) => ({ t: index, v: index }));
        return derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "t", y: "v" } }] }), rows);
    }

    it("keeps the runtime symbol under the hover count", () => {
        expect("symbolSize" in asObj(asArr(scatterOf(10).series)[0])).toBe(false);
    });

    it("takes the larger hit symbol over the hover count", () => {
        const series = asObj(asArr(scatterOf(2001).series)[0]);
        expect(series.symbolSize).toBe(SCATTER_HOVER_SYMBOL_SIZE);
        expect("itemStyle" in series).toBe(false);
    });

    it("takes the small symbol at a reduced opacity over the crowd count", () => {
        const series = asObj(asArr(scatterOf(10001).series)[0]);
        expect(series.symbolSize).toBe(SCATTER_CROWD_SYMBOL_SIZE);
        expect(series.symbolSize).not.toBe(SCATTER_HOVER_SYMBOL_SIZE);
        expect(asObj(series.itemStyle).opacity).toBe(SCATTER_CROWD_OPACITY);
    });

    it("holds the muted color beside the crowd opacity, thus neither field drops the other", () => {
        const rows: ChartRow[] = Array.from({ length: 10001 }, (_entry, index) => ({
            t: index,
            v: index,
            sig: index === 0 ? "up" : "ns",
        }));
        const series = asArr(derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "t", y: "v", group: "sig" } }] }), rows).series);
        expect(asObj(asObj(series[1]).itemStyle)).toEqual({ color: MUTED_CHART_COLOR, opacity: SCATTER_CROWD_OPACITY });
    });
});

describe("the chart text", () => {
    const rows: ChartRow[] = [
        { gene: "A", lfc: 2.9, p: 0.001, sig: "up_in_nonresponders" },
        { gene: "B", lfc: -2.4, p: 0.5, sig: "ns" },
        { gene: "C", lfc: 0.1, p: 0.9, sig: "ns" },
    ];

    it("titles the volcano axes with the quantities that the preset plots", () => {
        const option = derive(chartBlock("volcano", { x: "lfc", y: "p" }), rows);
        expect(asObj(option.xAxis).name).toBe("log2 fold change");
        expect(asObj(option.yAxis).name).toBe("−log10(p)");
    });

    it("titles the manhattan axes with the chromosome and the transformed p", () => {
        const positions: ChartRow[] = [
            { position: 10, p: 0.001, chrom: "1" },
            { position: 20, p: 0.5, chrom: "2" },
        ];
        const option = derive(chartBlock("manhattan", { x: "position", y: "p", group: "chrom" }), positions);
        expect(asObj(option.yAxis).name).toBe("−log10(p)");
        // The axis shows the chromosome names under their points, thus it names the chromosome.
        expect(asObj(option.xAxis).name).toBe("Chromosome");
    });

    it("keeps a declared column label over the preset title", () => {
        const option = derive(chartBlock("volcano", { x: "lfc", y: "p" }, { labels: { lfc: "Fold change (log2)" } }), rows);
        expect(asObj(option.xAxis).name).toBe("Fold change (log2)");
    });

    it("mutes the null category of an authored composition too, because the value reads as the null token", () => {
        const option = derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "lfc", y: "p", group: "sig" } }] }), rows);
        const series = asArr(option.series);
        expect(asObj(series[1]).name).toBe("ns");
        // An agent derives the split into a column of its own, thus the null group recedes there as well.
        expect(asObj(series[1]).itemStyle).toEqual({ color: MUTED_CHART_COLOR });
        expect("itemStyle" in asObj(series[0])).toBe(false);
    });

    it("reads the null token in each of its forms, and it folds the case", () => {
        for (const token of ["ns", "NS", "n.s.", "N.S.", "not significant", "Not Significant", "not_significant"]) {
            const tokenRows: ChartRow[] = [
                { gene: "A", lfc: 2.9, p: 0.001, sig: "up" },
                { gene: "B", lfc: -2.4, p: 0.5, sig: token },
            ];
            const series = asArr(derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "lfc", y: "p", group: "sig" } }] }), tokenRows).series);
            expect(asObj(series[1]).itemStyle).toEqual({ color: MUTED_CHART_COLOR });
        }
    });

    it("leaves a category that reads as a finding on the palette", () => {
        const otherRows: ChartRow[] = [
            { gene: "A", lfc: 2.9, p: 0.001, sig: "up" },
            { gene: "B", lfc: -2.4, p: 0.5, sig: "nonsignificant" },
        ];
        const series = asArr(derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "lfc", y: "p", group: "sig" } }] }), otherRows).series);
        // The token set is closed. A near miss states a category of its own, thus it keeps its palette color.
        expect("itemStyle" in asObj(series[1])).toBe(false);
    });

    it("mutes the null category of a grouped quick-path chart", () => {
        const series = asArr(derive(chartBlock("scatter", { x: "gene", y: "lfc", group: "sig" }), rows).series);
        expect(asObj(series[1]).name).toBe("ns");
        expect(asObj(series[1]).itemStyle).toEqual({ color: MUTED_CHART_COLOR });
    });

    it("labels each guide inside the plot at the far end of its line, thus no label covers a tick", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "p" } }],
                annotations: [
                    { kind: "reference-line", axis: "x", value: 1, label: "effect" },
                    { kind: "reference-line", axis: "y", value: 0.05, label: "p" },
                ],
            }),
            rows,
        );
        const marks = asArr(asObj(asObj(asArr(option.series)[0]).markLine).data);
        // A vertical line ends at the top of the plot, and a horizontal line ends at the right edge.
        expect(marks[0]).toEqual({ xAxis: 1, label: { show: true, position: "insideEndTop", formatter: "effect", color: CHART_INK } });
        expect(marks[1]).toEqual({ yAxis: 0.05, label: { show: true, position: "insideEndTop", formatter: "p", color: CHART_INK } });
    });

    it("names a group-less preset series with the preset title, thus the tooltip reads no machine text", () => {
        const quantiles: ChartRow[] = [
            { expected: 0.3, observed: 0.31 },
            { expected: 2, observed: 2.4 },
        ];
        // A QQ plot splits its rows by no rule of its own, thus one series takes the name of the y channel.
        const series = asArr(derive(chartBlock("qq", { x: "expected", y: "observed" }), quantiles).series);
        // The `{a}` of the tooltip template reads this name, and the y axis reads the same text.
        expect(asObj(series[0]).name).toBe("Observed −log10(p)");
    });

    it("keeps a declared label over the preset title in the series name too", () => {
        const option = derive(chartBlock("ma", { x: "lfc", y: "p" }, { labels: { p: "Adjusted p-value" } }), rows);
        expect(asObj(asArr(option.series)[0]).name).toBe("Adjusted p-value");
        expect(asObj(option.yAxis).name).toBe("Adjusted p-value");
    });

    /** A scatter split by an agent-derived column, with three guide lines. */
    const threeGuides: ChartComposition = {
        series: [{ form: "scatter", encoding: { x: "lfc", y: "p", group: "sig" } }],
        annotations: [
            { kind: "reference-line", axis: "y", value: 2 },
            { kind: "reference-line", axis: "x", value: -1 },
            { kind: "reference-line", axis: "x", value: 1 },
        ],
    };

    it("puts the guide lines on a series that no muted color paints", () => {
        // The null category appears first, thus the carrier of the marks is not the first emitted series.
        const nsFirst: ChartRow[] = [
            { gene: "B", lfc: -2.4, p: 0.5, sig: "ns" },
            { gene: "A", lfc: 2.9, p: 0.001, sig: "up_in_nonresponders" },
        ];
        const series = asArr(derive(composedBlock(threeGuides), nsFirst).series);
        expect(asObj(series[0]).name).toBe("ns");
        expect(asObj(series[0]).itemStyle).toEqual({ color: MUTED_CHART_COLOR });
        // The guides ride a silent carrier series, thus hiding the first legend entry keeps them visible.
        const guides = series.map(asObj).find((entry) => entry.id === GUIDE_CARRIER_ID);
        if (guides === undefined) throw new Error("expected a guide carrier series");
        expect("markLine" in asObj(series[0])).toBe(false);
        expect("markLine" in asObj(series[1])).toBe(false);
        expect(asArr(asObj(guides.markLine).data).length).toBe(3);
    });

    it("keeps the guide lines drawn in the SVG when the first legend series is hidden", async () => {
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "p", group: "sig" } }],
                annotations: [{ kind: "reference-line", axis: "y", value: 0.5 }],
            }),
            [
                { gene: "A", lfc: 1, p: 0.2, sig: "first" },
                { gene: "B", lfc: 2, p: 0.8, sig: "second" },
            ],
        );
        const runtime = await loadChartRuntime();
        const chart = runtime.init(null, undefined, { renderer: "svg", ssr: true, width: 400, height: 300 });
        try {
            chart.setOption({ ...option, animation: false, legend: { ...asObj(option.legend), selected: { first: false } } });
            expect(chart.renderToSVGString()).toContain("stroke-dasharray");
        } finally {
            chart.dispose();
        }
    });

    it("gives each facet panel a distinct guide carrier id and keeps grouped bar widths unchanged", async () => {
        const faceted = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "p", group: "sig" } }],
                facet: "sig",
                annotations: [{ kind: "reference-line", axis: "y", value: 0.5 }],
            }),
            [
                { gene: "A", lfc: 1, p: 0.2, sig: "first" },
                { gene: "B", lfc: 2, p: 0.8, sig: "second" },
            ],
        );
        const carrierIds = asArr(faceted.series).flatMap((entry) => {
            const id = asObj(entry).id;
            return typeof id === "string" && id.endsWith(GUIDE_CARRIER_ID) ? [id] : [];
        });
        expect(new Set(carrierIds).size).toBe(2);

        const bars = (annotations: ChartComposition["annotations"]) =>
            derive(
                composedBlock({
                    series: [{ form: "bar", encoding: { x: "gene", y: "p", group: "sig" } }],
                    annotations,
                }),
                [
                    { gene: "A", lfc: 1, p: 0.2, sig: "first" },
                    { gene: "A", lfc: 1, p: 0.8, sig: "second" },
                ],
            );
        const runtime = await loadChartRuntime();
        const barWidths = (option: EchartOption): string[] => {
            const chart = runtime.init(null, undefined, { renderer: "svg", ssr: true, width: 400, height: 300 });
            try {
                chart.setOption({ ...option, animation: false });
                return chart
                    .renderToSVGString()
                    .split("<path ")
                    .slice(1)
                    .filter((part) => part.includes('fill="#'))
                    .map((part) => part.split('d="')[1]?.split('"')[0] ?? "");
            } finally {
                chart.dispose();
            }
        };
        const guided = bars([{ kind: "reference-line", axis: "y", value: 0.5 }]);
        const carrier = asArr(guided.series)
            .map(asObj)
            .find((entry) => entry.id === GUIDE_CARRIER_ID);
        expect(carrier?.type).toBe("scatter");
        expect(barWidths(guided)).toEqual(barWidths(bars([])));
    });

    it("keeps the guide lines on the first series when every series is muted", () => {
        const allNull: ChartRow[] = [
            { gene: "B", lfc: -2.4, p: 0.5, sig: "ns" },
            { gene: "C", lfc: 0.1, p: 0.9, sig: "ns" },
        ];
        const series = asArr(derive(composedBlock(threeGuides), allNull).series);
        // No series can carry a guide clear of the muted color, thus each guide still reaches the page.
        expect(asArr(asObj(asObj(series[0]).markLine).data).length).toBe(3);
    });

    it("keeps a horizontal band on its default label position", () => {
        const option = derive(
            composedBlock({
                series: [{ form: "scatter", encoding: { x: "lfc", y: "p" } }],
                annotations: [{ kind: "reference-band", axis: "y", from: 0, to: 1, label: "range" }],
            }),
            rows,
        );
        const areas = asArr(asObj(asObj(asArr(option.series)[0]).markArea).data);
        expect(areas[0]).toEqual([{ yAxis: 0, label: { formatter: "range" } }, { yAxis: 1 }]);
    });

    it("reads a category series name as words, and keeps the raw value in the data rows", () => {
        const option = derive(chartBlock("bar", { x: "gene", y: "lfc", group: "sig" }), rows);
        const series = asArr(option.series);
        expect(asObj(series[0]).name).toBe("up in nonresponders");
        // The legend text is presentation. The plotted pair keeps the cells of the row.
        expect(pairsOf(asObj(series[0]).data)).toEqual([["A", 2.9]]);
        expect(asObj(option.xAxis).data).toEqual(["A", "B", "C"]);
    });

    it("prettifies the category half of a named series alone", () => {
        const option = derive(composedBlock({ series: [{ form: "line", encoding: { x: "gene", y: "lfc", group: "sig" }, name: "Effect_size" }] }), rows);
        // The author wrote the series name, thus it reaches the legend as written.
        expect(asObj(asArr(option.series)[0]).name).toBe("Effect_size (up in nonresponders)");
    });

    it("keeps a chart with no preset and no category byte-identical", () => {
        const option = derive(composedBlock({ series: [{ form: "scatter", encoding: { x: "lfc", y: "p" } }] }), rows);
        expect(JSON.stringify(option)).toBe(
            JSON.stringify({
                tooltip: { trigger: "item", formatter: "{a}: {c}" },
                xAxis: { type: "value", scale: true, name: "lfc", nameLocation: "middle", nameGap: 34, axisLabel: { interval: 0 } },
                yAxis: { type: "value", scale: true, name: "p", nameLocation: "middle", nameRotate: 90, nameGap: 10, axisLabel: { interval: 0 } },
                series: [
                    {
                        type: "scatter",
                        name: "p",
                        large: true,
                        largeThreshold: 2000,
                        data: [
                            [2.9, 0.001],
                            [-2.4, 0.5],
                            [0.1, 0.9],
                        ],
                    },
                ],
                legend: { show: false },
                grid: { top: "8%", bottom: "20%", left: "10%", right: "5%" },
            }),
        );
    });
});

describe("the quick-path transform", () => {
    it("derives the transformed column, and names the axis after it", () => {
        const rows: ChartRow[] = [
            { g: "A", v: 100 },
            { g: "B", v: 0 },
            { g: "C", v: 1000 },
        ];
        const option = derive(chartBlock("bar", { x: "g", y: { column: "v", transform: "log10" } }), rows);
        expect(asObj(option.yAxis).name).toBe("log10(v)");
        // The zero cell takes no logarithm, thus its row drops and no substitute value appears.
        expect(asObj(option.xAxis).data).toEqual(["A", "C"]);
        expect(pairsOf(asObj(asArr(option.series)[0]).data)).toEqual([
            ["A", 2],
            ["C", 3],
        ]);
    });

    it("titles a transformed axis with the declared label of its column inside the transform", () => {
        const rows: ChartRow[] = [
            { gene: "Kal1", count: 1341, condition: "treated" },
            { gene: "Kal1", count: 1237, condition: "untreated" },
        ];
        const box = derive(
            chartBlock("box", { x: "gene", y: { column: "count", transform: "log10" }, group: "condition" }, { labels: { count: "Normalized count" } }),
            rows,
        );
        expect(asObj(box.yAxis).name).toBe("log10(Normalized count)");
        const scatter = derive(
            chartBlock("scatter", { x: "count", y: { column: "count", transform: "neg_log10" }, label: "gene" }, { labels: { count: "Normalized count" } }),
            rows,
        );
        expect(asObj(scatter.yAxis).name).toBe("−log10(Normalized count)");
        // A column with no declared label keeps the derived name.
        expect(asObj(derive(chartBlock("box", { x: "gene", y: { column: "count", transform: "log10" } }), rows).yAxis).name).toBe("log10(count)");
    });

    it("refuses a transform over a column that no row holds", () => {
        const rows: ChartRow[] = [{ g: "A", v: 100 }];
        const problem = deriveChartOption(chartBlock("bar", { x: "g", y: { column: "invented", transform: "log10" } }, { id: "q1" }), rows)._unsafeUnwrapErr();
        expect(problem.detail).toContain("invented");
    });

    it("refuses a derived name that the bound table already holds", () => {
        // The derived column goes into a copy of each row. A write over a real column of the table would
        // plot the wrong cells under the right name.
        const rows: ChartRow[] = [{ g: "A", v: 100, "log10(v)": 7 }];
        const problem = deriveChartOption(chartBlock("bar", { x: "g", y: { column: "v", transform: "log10" } }, { id: "q2" }), rows)._unsafeUnwrapErr();
        expect(problem.kind).toBe("invalid-chart-input");
        expect(problem.detail).toContain("log10(v)");
    });
});

describe("the composition guards", () => {
    it("refuses a composition that carries no series", () => {
        // zod holds the one-series rule at parse time alone, so an empty series list is type-legal and reaches the derivation guard.
        const empty: ChartComposition = { series: [] };
        const problem = deriveChartOption(composedBlock(empty, { id: "ce" }), [{ t: 1 }])._unsafeUnwrapErr();
        expect(problem.kind).toBe("invalid-chart-input");
        expect(problem.blockId).toBe("ce");
        expect(problem.detail).toContain("no series");
    });
});

describe("the derivation of a dense chart", () => {
    const COLUMNS = ["gene", "log2fc", "padj", "arm"];

    /** A differential-expression table of `count` rows: a name, an effect, a p-value, and one of two arms. */
    function denseRows(count: number): ChartRow[] {
        const rows: ChartRow[] = [];
        for (let index = 0; index < count; index += 1) {
            rows.push({ gene: `G${index}`, log2fc: (index % 400) / 100 - 2, padj: (index + 1) / (count * 10), arm: index % 3 === 0 ? "a" : "b" });
        }
        return rows;
    }

    /** The volcano of the bound table, with a name on each point. */
    const volcano: ChartBlock = chartBlock("volcano", { x: "log2fc", y: "padj", label: "gene" });

    it("gives one option for one input, thus two derivations match", () => {
        const rows = denseRows(6000);
        const first = deriveChart(volcano, rows, COLUMNS)._unsafeUnwrap();
        const second = deriveChart(volcano, rows, COLUMNS)._unsafeUnwrap();

        expect(JSON.stringify(second.option)).toBe(JSON.stringify(first.option));
    });
});

/**
 * The shared vector of the channel transforms.
 *
 * A chart that reads the payload transforms its columns in the browser. Thus one rule has two
 * realizations: `transformColumn` here, and the `reportTransform` fragment that the chart bootstrap
 * inlines. Each entry runs through both, and the two must give one list of numbers.
 */
describe("the channel transform", () => {
    /** One entry of the vector: the cells of one column, the transform, and the values that it gives. */
    type Entry = {
        readonly cells: (string | number)[];
        readonly transform: ChartTransform;
        readonly expected: (number | null)[];
    };

    const VECTOR: readonly Entry[] = [
        // `log10` and `neg_log10` give no value for a cell that is not positive, thus such a point drops.
        { cells: [1, 10, 0.001], transform: "log10", expected: [0, 1, -3] },
        { cells: [0, -2, "0.01"], transform: "log10", expected: [null, null, -2] },
        { cells: [0.05, 1e-8, "2.7e-10"], transform: "neg_log10", expected: [-Math.log10(0.05), 8, -Math.log10(2.7e-10)] },
        { cells: ["NA", "", 0], transform: "neg_log10", expected: [null, null, null] },
        // `abs` reads a negative cell and a numeric text alike.
        { cells: [-3.5, 2, "-1.25"], transform: "abs", expected: [3.5, 2, 1.25] },
        // A competition rank shares a place on a tie, thus the place after a tie of two skips one number.
        { cells: [5, 1, 5, 2], transform: "rank", expected: [3, 1, 3, 2] },
        { cells: ["10", "9", "NA", "9"], transform: "rank", expected: [3, 1, null, 1] },
        { cells: [0, -0, 2], transform: "rank", expected: [1, 1, 3] },
    ];

    /** The transform of one column of cells. The helper reads rows, thus each cell rides one row. */
    function transformed(entry: Entry): (number | null)[] {
        return transformColumn(
            entry.cells.map((cell) => ({ value: cell })),
            "value",
            entry.transform,
        );
    }

    it("gives the stated values", () => {
        expect(VECTOR.map(transformed)).toEqual(VECTOR.map((entry) => entry.expected));
    });
});

describe("a dense category axis", () => {
    /** The mutation burden of a cohort: one bar for each sample, the largest count first. */
    const burdenRows: ChartRow[] = Array.from({ length: 200 }, (_, index) => ({ sample: `TCGA-AB-${2800 + index}`, mutations: 200 - index }));

    /** The height of one line of the chart text, as a share of the text size. An upright label takes one line along the axis. */
    const LINE_SHARE = 1.3;

    /** The width of the plot, in pixels: the chart width, by default the page chart body, less the two side margins of the grid. */
    function plotWidthPx(grid: Record<string, unknown>, widthPx = CHART_PAGE_WIDTH_PX): number {
        const share = (value: unknown): number => (typeof value === "string" && value.endsWith("%") ? Number.parseFloat(value) / 100 : 0);
        return widthPx * (1 - share(grid.left) - share(grid.right));
    }

    /**
     * The count of labels that the axis prints. A numeric interval prints every (interval + 1)th label. Any other
     * interval leaves the choice to the runtime, which the layout discipline forbids, thus it counts every label.
     */
    function printedLabels(count: number, label: Record<string, unknown>): number {
        if (label.show === false) return 0;
        return typeof label.interval === "number" ? Math.ceil(count / (label.interval + 1)) : count;
    }

    it("prints no more upright labels than the plot width holds at the page text size", () => {
        const option = derive(chartBlock("bar", { x: "sample", y: "mutations" }, { id: "mut-burden" }), burdenRows);
        const xAxis = asObj(option.xAxis);
        const label = asObj(xAxis.axisLabel);
        const fontPx = typeof label.fontSize === "number" ? label.fontSize : CHART_PAGE_TEXT_PX;
        const room = Math.floor(plotWidthPx(asObj(option.grid)) / (fontPx * LINE_SHARE));
        expect(asArr(xAxis.data).length).toBe(200);
        expect(label.rotate).toBe(90);
        expect(printedLabels(200, label)).toBeLessThanOrEqual(room);
    });

    it("names the bar under the pointer in the axis tooltip, because a thinned axis prints no label for some bars", () => {
        const option = derive(chartBlock("bar", { x: "sample", y: "mutations" }, { id: "mut-burden" }), burdenRows);
        expect(option.tooltip).toEqual({ trigger: "axis" });
    });

    it("prints no more upright labels in each facet panel than the panel width holds", () => {
        const rows = burdenRows.map((row, index) => ({ ...row, cohort: index % 2 === 0 ? "Control" : "Treated" }));
        const option = derive(chartBlock("bar", { x: "sample", y: "mutations", facet: "cohort" }, { id: "mut-burden" }), rows);
        const grids = asArr(option.grid).map(asObj);
        const axes = asArr(option.xAxis).map(asObj);
        expect(axes.length).toBe(2);
        for (const axis of axes) {
            const label = asObj(axis.axisLabel);
            const panelPx = (CHART_PAGE_WIDTH_PX * Number.parseFloat(textOf(grids[optionNumber(axis.gridIndex)]?.width))) / 100;
            expect(label.rotate).toBe(90);
            expect(printedLabels(200, label)).toBeLessThanOrEqual(Math.floor(panelPx / (CHART_PAGE_TEXT_PX * LINE_SHARE)));
        }
    });

    it("thins the upright labels again at the width and the text size of each export, on the page as on the server", () => {
        const option = derive(chartBlock("bar", { x: "sample", y: "mutations" }, { id: "mut-burden" }), burdenRows);
        for (const size of Object.values(CHART_EXPORT_SIZES)) {
            const exported = exportOption(option, size.textPx, size.widthPx, size.heightPx);
            const label = asObj(asObj(exported.xAxis).axisLabel);
            const room = Math.floor(plotWidthPx(asObj(exported.grid), size.widthPx) / (size.textPx * LINE_SHARE));
            expect(label.rotate).toBe(90);
            expect(printedLabels(200, label)).toBeLessThanOrEqual(room);
        }
    });
});
