import { beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";

import type { ChartBlock } from "../../contracts/report-blocks.js";
import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { registerChartParts } from "../chart-draw.js";
import { loadChartRuntime, renderChartSvg, type ChartRuntime } from "../chart-export.js";
import { deriveChartOption, type ChartRow, type EchartOption } from "../chart.js";
import { CHART_INK, CHART_PALETTE, chartPageSize, MUTED_CHART_COLOR } from "../design.js";
import { deriveView } from "../derive-view.js";
import { shownRows, viewTable, type ChartView, type ViewTable } from "../view-rows.js";
import { workbenchChart, type WorkbenchChart } from "../workbench-chart.js";
import { optionArray, optionAt, optionList, seriesOf } from "./options.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;

const PAGE = { widthPx: 600, heightPx: 400 };
const BAR = { type: "bar", x: "arm", y: "value" } as const;
const BOX = { type: "box", x: "arm", y: "value" } as const;
const HISTOGRAM = { type: "histogram", x: "value" } as const;
const LINE = { type: "line", x: "time", y: "value" } as const;

/** Two arms with two batches, a row with no value, and a row that a filter removes. */
const SAMPLES: readonly ChartRow[] = [
    { id: 0, arm: "gone", batch: "a", value: 100, time: 9 },
    { id: 1, arm: "control", batch: "a", value: 1, time: 5 },
    { id: 2, arm: "treated", batch: "a", value: 4, time: 1 },
    { id: 3, arm: "control", batch: "a", value: 2, time: 4 },
    { id: 4, arm: "treated", batch: "b", value: 8, time: 2 },
    { id: 5, arm: "control", batch: "b", time: 6 },
    { id: 6, arm: "control", batch: "a", value: 6, time: 3 },
    { id: 7, arm: "treated", batch: "a", value: 6, time: 7 },
];
const WITHOUT_GONE: TableInput["filters"] = [{ kind: "set", column: "arm", values: ["gone"], exclude: true }];

function viewOf(chart: TableInput["chart"], more: Partial<TableInput> = {}): ChartView {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart, ...more });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const tableOf = (rows: readonly ChartRow[]): ViewTable => viewTable([...new Set(rows.flatMap((row) => Object.keys(row)))], rows, true);
const appOf = (view: ChartView, rows: readonly ChartRow[] = SAMPLES): WorkbenchChart =>
    workbenchChart(view, { table: tableOf(rows), trees: {} }, PAGE)._unsafeUnwrap();
const pictureOf = (view: ChartView, rows: readonly ChartRow[] = SAMPLES) => deriveView(view, { table: tableOf(rows), trees: {} })._unsafeUnwrap();

/** The chart of a report block over the same columns. */
function reportOf(chart: NonNullable<TableInput["chart"]>, rows: readonly ChartRow[]): EchartOption {
    const { type, ...encoding } = chart;
    const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
    return deriveChartOption({ kind: "chart", id: "figure", binding, chartType: type, encoding }, rows)._unsafeUnwrap();
}

/** The rows of each mark of each series of one type, in the order of the series. */
const marksOf = ({ option, rows }: WorkbenchChart, type: string): number[][] =>
    seriesOf(option).flatMap((series, index) => {
        const held = rows[index];
        if (series.type !== type || held === undefined) return [];
        if (held instanceof Uint32Array) throw new Error("the series holds points");
        return held.map((places) => [...places]);
    });

/** Each row that a series draws, in the order of the rows. */
const drawnRows = (places: WorkbenchChart["rows"]): number[] => {
    const rows = places.flatMap((held) => (held === undefined ? [] : [...held].flatMap((mark) => (typeof mark === "number" ? [mark] : [...mark]))));
    return [...new Set(rows)].sort((a, b) => a - b);
};

/** The row and the value of each sample. */
const samplesOf = ({ option, rows }: WorkbenchChart): { row: number | undefined; value: unknown }[] =>
    seriesOf(option).flatMap((series, index) => {
        const held = rows[index];
        if (series.type !== "scatter" || !(held instanceof Uint32Array)) return [];
        const { data } = series;
        const values =
            data instanceof Float64Array
                ? Array.from({ length: data.length / 2 }, (_, i) => data[2 * i + 1])
                : optionList(data).map((item) => (isUnknownArray(item) ? item[1] : undefined));
        expect(values).toHaveLength(held.length);
        return values.map((value, item) => ({ row: held[item], value }));
    });

const itemCount = ({ data }: EchartOption): number => (data instanceof Float64Array ? data.length : optionList(data).length);
const typesIn = (option: EchartOption): unknown[] => seriesOf(option).map(({ type }) => type);

let echarts: ChartRuntime;
beforeAll(async () => {
    echarts = await loadChartRuntime();
});

const drawnRect = z.object({
    type: z.literal("rect"),
    shape: z.object({ x: z.number(), width: z.number(), height: z.number() }),
    style: z.object({ fill: z.string() }),
});
type DrawnBar = z.infer<typeof drawnRect>["shape"];

const drawnLine = z.object({
    type: z.literal("line"),
    shape: z.object({ x1: z.number(), x2: z.number() }),
    style: z.object({ stroke: z.string() }),
});

const drawnPolyline = z.object({
    type: z.literal("ec-polyline"),
    shape: z.object({ points: z.union([z.instanceof(Float32Array), z.instanceof(Float64Array)]) }),
});

/** Each element that the chart runtime draws, read by one of the schemas above. */
function drawnElements<Element>(option: EchartOption, schema: z.ZodType<Element>): Element[] {
    registerChartParts(echarts);
    const chart = echarts.init(null, chartPageSize(320).theme, { renderer: "svg", ssr: true, width: 600, height: 400 });
    try {
        chart.setOption({ ...option, animation: false });
        return chart
            .getZr()
            .storage.getDisplayList(true)
            .flatMap((element) => {
                const read = schema.safeParse(element);
                return read.success ? [read.data] : [];
            });
    } finally {
        chart.dispose();
    }
}

const drawnBars = (option: EchartOption, color: string | undefined): DrawnBar[] =>
    drawnElements(option, drawnRect).flatMap(({ shape, style }) => (style.fill === color ? [{ ...shape, height: Math.abs(shape.height) }] : []));

const drawnLines = (option: EchartOption, color: string): z.infer<typeof drawnLine>["shape"][] =>
    drawnElements(option, drawnLine).flatMap(({ shape, style }) => (style.stroke === color ? [shape] : []));

describe("the rows of a mark", () => {
    const view = (chart: TableInput["chart"], more: Partial<TableInput> = {}) => viewOf(chart, { filters: WITHOUT_GONE, ...more });

    it("scenario: The rows of a bin, a bar, and a box", () => {
        for (const [chart, type] of [
            [BAR, "bar"],
            [{ ...BAR, group: "batch" }, "bar"],
            [BOX, "boxplot"],
            [{ ...BOX, group: "batch" }, "boxplot"],
            [HISTOGRAM, "bar"],
            [{ ...HISTOGRAM, group: "arm" }, "bar"],
            [{ ...HISTOGRAM, group: "arm", arrangement: "overlaid" }, "bar"],
        ] as const) {
            const marks = marksOf(appOf(view(chart)), type);

            expect(marks.flat().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 6, 7]);
            for (const rows of marks) expect(rows).toEqual([...rows].sort((a, b) => a - b));
        }
        expect(marksOf(appOf(view(BAR)), "bar")).toEqual([
            [1, 3, 6],
            [2, 4, 7],
        ]);
        expect(marksOf(appOf(view({ ...BOX, group: "batch" })), "boxplot")).toEqual([[1, 3, 6], [2, 7], [], [4]]);
    });

    it("a bar of one row and its whisker give the row", () => {
        const rows = ["a", "b"].map((arm, i) => ({ arm, value: i + 2, low: i + 1, high: i + 3 }));

        const app = appOf(viewOf({ ...BAR, low: "low", high: "high" }), rows);

        expect(marksOf(app, "bar")).toEqual([[0], [1]]);
        expect(marksOf(app, "custom")).toEqual([[0], [1]]);
        expect(marksOf(appOf(viewOf(BAR), rows), "bar")).toEqual([[0], [1]]);
    });

    it("a bar with no value holds no row", () => {
        const rows: ChartRow[] = [{ arm: "a", value: 2 }, { arm: "b" }, { arm: "c", value: 3 }];

        expect(marksOf(appOf(viewOf(BAR), rows), "bar")).toEqual([[0], [], [2]]);
    });

    it("scenario: A line whose rows are not in order", () => {
        const { option, rows } = appOf(view(LINE));

        const [series] = seriesOf(option);
        const [places] = rows;
        if (!(places instanceof Uint32Array)) throw new Error("a line holds points");
        const data = series?.data;
        const pairs = data instanceof Float64Array ? [...places].map((_, i) => [data[2 * i], data[2 * i + 1]]) : optionList(data);
        expect([...places]).toEqual([2, 4, 6, 3, 1, 5, 7]);
        expect(pairs).toEqual([...places].map((row) => [SAMPLES[row]?.time, SAMPLES[row]?.value]));
    });

    it("the samples and the outliers of a box give their rows", () => {
        for (const chart of [BOX, { ...BOX, group: "batch" }, BAR, { ...BAR, group: "batch" }]) {
            const samples = samplesOf(appOf(view(chart)));

            expect(samples.map(({ row }) => row ?? -1).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 6, 7]);
            for (const { row, value } of samples) expect(value).toBe(SAMPLES[row ?? -1]?.value);
        }
        const rows = [...Array.from({ length: 10 }, (_, i) => ({ arm: "a", value: i })), { arm: "a", value: 500 }];
        expect(samplesOf(appOf(viewOf(BOX, { look: { samples: false } }), rows))).toEqual([{ row: 10, value: 500 }]);
    });

    it("scenario: The table is in a worker of the app, for marks", () => {
        const app = appOf(view({ ...HISTOGRAM, group: "arm" }));

        expect(structuredClone(app)).toEqual(app);
    });
});

describe("the bins of a histogram", () => {
    it("scenario: A value on the edge of two bins", () => {
        const rows = Array.from({ length: 64 }, (_, i) => ({ value: i % 8, arm: i % 3 === 0 ? "a" : "b" }));
        for (const chart of [HISTOGRAM, { ...HISTOGRAM, group: "arm" }]) {
            const app = appOf(viewOf(chart), rows);

            const groups = app.rows.length;
            const marks = marksOf(app, "bar");
            const bins = app.bins ?? [];
            expect(marks).toHaveLength(bins.length * groups);
            for (const [bin, range] of bins.entries()) {
                const held = Array.from({ length: groups }, (_, group) => marks[group * bins.length + bin] ?? [])
                    .flat()
                    .sort((a, b) => a - b);
                if (range === undefined) {
                    expect(held).toEqual([]);
                    continue;
                }
                const kept = shownRows(viewOf(chart, { filters: [{ kind: "range", column: "value", ...range }] }), tableOf(rows))._unsafeUnwrap();
                expect(kept).toEqual(held);
            }
            expect(bins.filter((range) => range !== undefined)).toHaveLength(7);
        }
        expect(appOf(viewOf(BAR)).bins).toBeUndefined();
    });

    it("scenario: One far value", () => {
        const rows = [...Array.from({ length: 1_000 }, (_, i) => ({ value: i / 1_000 })), { value: 1_000_000 }];

        const [series] = seriesOf(pictureOf(viewOf(HISTOGRAM), rows).option);

        const counts = optionList(series?.data).map((item) => (isUnknownArray(item) ? Number(item[1]) : Number.NaN));
        expect(counts).toHaveLength(200);
        expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1_001);
    });
});

describe("the numbers of a column", () => {
    it("a text column of numbers gives the ranges of its bins", () => {
        const { bins, rows } = appOf(
            viewOf(HISTOGRAM),
            ["1", "2", "3"].map((value) => ({ value })),
        );

        const held = rows.flatMap((marks) => (marks === undefined || marks instanceof Uint32Array ? [] : marks.map((places) => places.length > 0)));
        expect(bins?.map((range) => range !== undefined)).toEqual(held);
        expect([bins?.at(0)?.from, bins?.at(-1)?.to]).toEqual([1, 3]);
    });

    it("limits on a box plot read a text column of numbers, and no infinite value", () => {
        const limited = (values: readonly (string | number)[], y: { min: number; max: number }) =>
            deriveView(viewOf(BOX, { axes: { y } }), { table: tableOf(values.map((value) => ({ arm: "a", value }))), trees: {} });

        expect(limited(["1", "2", "3"], { min: 0, max: 5 })._unsafeUnwrap().facts.leftOut).toEqual([]);
        expect(limited([1, 2, Number.POSITIVE_INFINITY], { min: 1_000, max: 2_000 })._unsafeUnwrapErr()).toContain("no mark is inside the limits");
    });

    it("limits on a bar and on a line read a text column of numbers", () => {
        const rows = ["10", "20"].map((value, time) => ({ arm: `a${String(time)}`, time, value }));
        for (const chart of [BAR, LINE]) {
            const limited = (y: { min: number; max: number }) => deriveView(viewOf(chart, { axes: { y } }), { table: tableOf(rows), trees: {} });

            expect(limited({ min: 5, max: 15 })._unsafeUnwrap().facts.leftOut).toEqual([]);
            expect(limited({ min: 1_000, max: 2_000 })._unsafeUnwrapErr()).toContain("no mark is inside the limits");
        }
    });

    it("a text that is no number does not stop the log axis of a box plot", () => {
        const { option, facts } = pictureOf(
            viewOf(BOX, { axes: { y: { log: true } } }),
            [1, 10, "failed"].map((value) => ({ arm: "a", value })),
        );

        expect([optionAt(option, "yAxis").type, facts.leftOut]).toEqual(["log", []]);
    });

    it.each([
        ["a histogram, for the span", HISTOGRAM, [-1e308, 0, 1e308]],
        ["a histogram, for the middle of a bin", HISTOGRAM, [1e308, 1.1e308]],
        ["a bar of means", BAR, [1e308, 1.5e308]],
        ["a whisker", BAR, [1e200, -1e200]],
    ] as const)("values that are too large give a reason, for %s", (_name, chart, values) => {
        const result = deriveView(viewOf(chart), { table: tableOf(values.map((value) => ({ arm: "a", value }))), trees: {} });

        expect(result._unsafeUnwrapErr()).toContain("too large");
    });
});

describe("a histogram with groups", () => {
    const GROUPED = { ...HISTOGRAM, group: "arm" } as const;
    const rows = [1, 1, 1, 9].map((value) => ({ value, arm: "a" })).concat([1, 1].map((value) => ({ value, arm: "b" })));

    it("scenario: Stacked groups", () => {
        const stacked = appOf(viewOf(GROUPED), rows);
        const overlaid = appOf(viewOf({ ...GROUPED, arrangement: "overlaid" }), rows);

        const barsOf = ({ option, colors }: WorkbenchChart, group: string): DrawnBar | undefined => drawnBars(option, colors.get(group))[0];
        const [a, b] = [barsOf(stacked, "a"), barsOf(stacked, "b")];
        // The bin holds 3 rows of the group a, and 2 rows of the group b.
        expect((a?.height ?? 0) / (b?.height ?? 1)).toBeCloseTo(3 / 2, 5);
        expect([a?.x, a?.width]).toEqual([b?.x, b?.width]);
        expect(optionList(seriesOf(stacked.option).map(({ stack }) => stack))).toEqual(["total", "total"]);
        expect([...overlaid.colors]).toEqual([...stacked.colors]);
        expect(overlaid.bins).toEqual(stacked.bins);
        expect(pictureOf(viewOf({ ...GROUPED, arrangement: "overlaid" }), rows).option.legend).toEqual(pictureOf(viewOf(GROUPED), rows).option.legend);
    });

    it("scenario: The histogram of a report", () => {
        const { option } = pictureOf(viewOf({ ...GROUPED, arrangement: "overlaid" }), rows);

        expect(option).toEqual(reportOf(GROUPED, rows));
        expect(pictureOf(viewOf(GROUPED), rows).option).not.toEqual(option);
    });

    it("a column of too many groups gives a reason", () => {
        const many = Array.from({ length: 20_000 }, (_, i) => ({ value: i % 97, arm: `g${String(i)}` }));

        const result = workbenchChart(viewOf(GROUPED), { table: tableOf(many), trees: {} }, PAGE);

        expect(result._unsafeUnwrapErr()).toContain("20000 groups");
    });

    it("the rows with no group count as a group, and a long name of a column is cut", () => {
        const group = "g".repeat(5_000);
        const many: ChartRow[] = [...Array.from({ length: 500 }, (_, i) => ({ value: i, [group]: `g${String(i)}` })), { value: 1 }];

        const reason = workbenchChart(viewOf({ ...HISTOGRAM, group }), { table: tableOf(many), trees: {} }, PAGE)._unsafeUnwrapErr();

        expect(reason).toContain("501 groups");
        expect(reason.length).toBeLessThan(300);
    });
});

describe("rows with no group", () => {
    const rows: ChartRow[] = [
        { arm: "x", value: 1, batch: "a" },
        { arm: "x", value: 1 },
        { arm: "x", value: 3, batch: "a" },
        { arm: "x", value: 3 },
    ];

    it("stack in a histogram as each group does", () => {
        const { option } = appOf(viewOf({ ...HISTOGRAM, group: "batch" }), rows);

        expect(seriesOf(option).map(({ stack }) => stack)).toEqual(["total", "total"]);
    });

    it.each([
        ["a histogram", { ...HISTOGRAM, group: "batch" }],
        ["a bar chart", { ...BAR, group: "batch" }],
        ["a box plot", { ...BOX, group: "batch" }],
        ["a scatter plot", { type: "scatter", x: "value", y: "value", group: "batch" }],
    ] as const)("leave %s when the view hides them", (_name, chart) => {
        const { rows: places } = appOf(viewOf(chart, { look: { hiddenGroups: [null] } }), rows);

        expect(drawnRows(places)).toEqual([0, 2]);
    });
});

describe("rows with no group, in a chart whose category column is its group column (report-render spec)", () => {
    const armsOf = (...arms: (string | undefined)[]): ChartRow[] =>
        arms.map((arm, value) => {
            const row: ChartRow = { value };
            if (arm !== undefined) row.arm = arm;
            return row;
        });
    const TWO_EACH = armsOf("a", undefined, "a", undefined, "No group", "No group");
    const ONE_EACH = armsOf("a", undefined, "No group");

    describe.each([
        ["bar chart of means", { ...BAR, group: "arm" }, TWO_EACH],
        ["bar chart of one row for each arm", { ...BAR, group: "arm" }, ONE_EACH],
        ["box plot", { ...BOX, group: "arm" }, TWO_EACH],
        ["scatter plot", { type: "scatter", x: "arm", y: "value", group: "arm" }, TWO_EACH],
        ["line chart", { type: "line", x: "arm", y: "value", group: "arm" }, TWO_EACH],
    ] as const)("a %s", (_name, chart, rows) => {
        it("scenario: A chart whose group column is its category column", () => {
            const { seriesGroups, option } = pictureOf(viewOf(chart), rows);
            const named = seriesOf(option).map(({ name }, index) => [seriesGroups[index], name]);

            expect(new Set(seriesGroups)).toEqual(new Set(["a", null, "No group"]));
            expect(named.filter(([group]) => group === null).every(([, name]) => name === undefined)).toBe(true);
            const [axis] = isUnknownArray(option.xAxis) ? option.xAxis : [option.xAxis];
            expect(axis).toMatchObject({ data: ["a", "No group (empty)", "No group"] });
        });

        it.each([null, "No group"])("scenario: A view hides the rows with no group (%p, and the real group stays apart)", (group) => {
            const view = viewOf(chart, { look: { hiddenGroups: [group] } });
            const left = rows.flatMap(({ arm }, row) => ((arm ?? null) === group ? [] : [row]));
            const { option, seriesRows, seriesGroups } = pictureOf(view, rows);
            const hidden = seriesOf(option).filter((_series, index) => seriesGroups[index] === group);

            expect(drawnRows(appOf(view, rows).rows)).toEqual(left);
            expect(drawnRows(seriesRows)).toEqual(left);
            expect(hidden.length).toBeGreaterThan(0);
            expect(hidden.map(({ data }) => data)).toEqual(hidden.map(() => []));
        });
    });
});

describe("two groups with one name in the legend", () => {
    const rows = ["group_a", "group a"].flatMap((batch, i) => [1, 2, 3].map((value) => ({ arm: "x", batch, value: value + 10 * i })));

    it("the median line of a hidden group leaves, and the one of the other group stays", () => {
        const medians = (hiddenGroups: string[]): unknown[] =>
            seriesOf(appOf(viewOf({ ...BOX, group: "batch" }, { look: { samples: false, hiddenGroups } }), rows).option)
                .map(({ markLine }) => markLine)
                .filter((line) => line !== undefined);
        const [first, second] = medians([]);

        expect(first).not.toEqual(second);
        expect(medians(["group_a"])).toEqual([second]);
        expect(medians(["group a"])).toEqual([first]);
    });

    it("the whisker of a bar of one row has the group of its bar", () => {
        const { seriesGroups } = pictureOf(viewOf({ ...BAR, group: "batch" }, { look: { samples: false } }), rows.slice(2));

        expect(seriesGroups).toEqual(["group_a", "group_a", "group a", "group a"]);
    });
});

describe("a bar of more rows", () => {
    const THREE = [1, 2, 6].map((value) => ({ arm: "a", value }));

    it("scenario: Three samples of one condition", () => {
        const { option } = pictureOf(viewOf(BAR), [...THREE, { arm: "b", value: 5 }]);

        const [bars, whiskers] = seriesOf(option);
        expect(optionList(bars?.data)).toEqual([
            ["a", 3],
            ["b", 5],
        ]);
        const [whisker, ...others] = optionList(whiskers?.data).filter((item) => isUnknownArray(item) && typeof item[2] === "number");
        expect(others).toEqual([]);
        if (!isUnknownArray(whisker)) throw new Error("the bar has no whisker");
        expect(Number(whisker[2])).toBeCloseTo(0.354, 3);
        expect(Number(whisker[3])).toBeCloseTo(5.646, 3);
        expect(optionAt(option, "yAxis").name).toBe("value (mean ± SD)");
    });

    it("scenario: One row for each bar", () => {
        const rows = ["a", "b", "c"].map((arm, value) => ({ arm, value }));

        const { option, facts } = pictureOf(viewOf(BAR), rows);

        expect(option).toEqual(reportOf(BAR, rows));
        expect(facts.leftOut).toEqual([]);
    });

    it("a report draws only the cells of its table", () => {
        const [bars] = seriesOf(reportOf(BAR, THREE));

        expect(optionList(bars?.data)).toHaveLength(3);
        expect(typesIn(reportOf(BAR, THREE))).toEqual(["bar"]);
    });

    it("scenario: Limits for a bar of three rows", () => {
        const rows = THREE.map((row) => ({ ...row, low: 0, high: 9 }));

        const result = deriveView(viewOf({ ...BAR, low: "low", high: "high" }), { table: tableOf(rows), trees: {} });

        expect(result._unsafeUnwrapErr()).toContain('"a"');
        expect(result._unsafeUnwrapErr()).toContain("3 rows");
    });

    it("a text in the values is no row of a bar with limits", () => {
        const rows = [
            { arm: "a", value: 2, low: 1, high: 3 },
            { arm: "a", value: "failed", low: 1, high: 3 },
        ];

        expect(appOf(viewOf({ ...BAR, low: "low", high: "high" }), rows).facts.rows.shown).toBe(2);
    });

    it("each bar of a group has its whisker over its middle, in the ink", () => {
        const app = appOf(viewOf({ ...BAR, group: "batch" }, { look: { samples: false } }), SAMPLES.concat({ id: 8, arm: "treated", batch: "b", value: 9 }));

        const middles = ["a", "b"].flatMap((group) => drawnBars(app.option, app.colors.get(group)).map(({ x, width }) => x + width / 2));
        const whiskers = drawnLines(app.option, CHART_INK).flatMap(({ x1, x2 }) => (x1 === x2 ? [x1] : []));
        // The bar of `gone` and the bar of one row have no whisker.
        expect(whiskers).toHaveLength(3);
        const over = whiskers.map((x) => middles.findIndex((middle) => Math.abs(middle - x) < 1));
        expect(over).not.toContain(-1);
        expect(new Set(over).size).toBe(3);
        expect([...app.colors]).toEqual([
            ["a", CHART_PALETTE[0]],
            ["b", CHART_PALETTE[1]],
        ]);
    });
});

describe("the colors of the bars of means", () => {
    it.each([
        ["with no group", undefined, [CHART_PALETTE[1]]],
        ["of a muted group", "ns", [MUTED_CHART_COLOR, CHART_PALETTE[0]]],
    ] as const)("the whisker of the bars %s takes no color of the palette", (_name, first, expected) => {
        const rows = [first, "b"].flatMap((batch) => [1, 2].map((value): ChartRow => (batch === undefined ? { arm: "x", value } : { arm: "x", value, batch })));
        const view = viewOf({ ...BAR, group: "batch" }, { look: { samples: false } });

        const app = appOf(view, rows);

        expect([...app.colors.values()]).toEqual([...expected]);
        expect(drawnBars(app.option, app.colors.get("b"))).toHaveLength(1);
        expect(drawnBars(pictureOf(view, rows).option, app.colors.get("b"))).toHaveLength(1);
    });
});

describe("the samples of a view", () => {
    const crowd = (count: number): ChartRow[] => Array.from({ length: count }, (_, i) => ({ arm: "a", value: Math.sin(i) }));

    it.each([
        ["a box plot", BOX],
        ["a bar chart", BAR],
    ] as const)("scenario: A large category, for %s", (_name, chart) => {
        const countOf = (samples: boolean | null, rows: number): number => samplesOf(appOf(viewOf(chart, { look: { samples } }), crowd(rows))).length;

        expect([countOf(null, 200), countOf(null, 201), countOf(true, 201), countOf(false, 200)]).toEqual([200, 0, 201, 0]);
    });

    it("scenario: No samples", () => {
        const rows = [...Array.from({ length: 9 }, (_, i) => ({ arm: "a", value: i })), { arm: "a", value: 90 }];

        const { option } = pictureOf(viewOf(BOX, { look: { samples: false } }), rows);

        expect(typesIn(option)).toEqual(["boxplot", "scatter"]);
        expect(seriesOf(option)[1]?.data).toEqual([[0, 90]]);
    });

    it("the samples of a large category take their places from the fixed sequence, because the jitter grows with the square of the count", () => {
        const axisOf = (rows: number): unknown => {
            const { xAxis } = pictureOf(viewOf(BOX, { look: { samples: true } }), crowd(rows)).option;
            return isUnknownArray(xAxis) ? "the slot axis" : optionAt({ xAxis }, "xAxis").jitterOverlap;
        };

        expect([axisOf(200), axisOf(201)]).toEqual([false, "the slot axis"]);
    });

    it("scenario: Many samples over a box and over a bar", () => {
        const twoGroups = crowd(3_000).map((row, i) => ({ ...row, batch: i % 2 === 0 ? "a" : "b" }));
        for (const [chart, type, marks] of [
            [BOX, "boxplot", 1],
            [{ ...BOX, group: "batch" }, "boxplot", 2],
            [BAR, "custom", 1],
            [{ ...BAR, group: "batch" }, "custom", 2],
        ] as const) {
            const series = seriesOf(pictureOf(viewOf(chart, { look: { samples: true } }), twoGroups).option);

            const over = series.filter((entry) => entry.type === type);
            const highest = Math.max(...series.flatMap((entry) => (entry.type === "scatter" ? [Number(entry.z)] : [])));
            expect(over).toHaveLength(marks);
            for (const mark of over) {
                expect(Number(mark.z)).toBeGreaterThan(highest);
                // The fill of a box is the ground of the page, and it would cover the samples.
                if (type === "boxplot") expect(optionAt(mark, "itemStyle").color).toBe("transparent");
            }
        }
    });

    it("201 samples are too many for a box under its points, and 200 are not", () => {
        const zOf = (count: number): unknown => seriesOf(pictureOf(viewOf(BOX, { look: { samples: true } }), crowd(count)).option)[0]?.z;

        expect([zOf(200), zOf(201)]).toEqual([undefined, 6]);
    });

    it("a box with few samples stays the box of a report", () => {
        expect(pictureOf(viewOf(BOX), crowd(200)).option).toEqual(reportOf(BOX, crowd(200)));
    });

    it("the radius and the opacity apply to the samples", () => {
        const { option, facts } = pictureOf(viewOf(BOX, { look: { pointSize: 4, opacity: 0.5 } }));

        const [samples] = seriesOf(option).filter(({ type }) => type === "scatter");
        expect(samples?.symbolSize).toBe(8);
        expect(optionAt(samples ?? {}, "itemStyle").opacity).toBe(0.5);
        expect(facts.leftOut).toEqual([]);
    });
});

describe("the settings of a view on marks", () => {
    const VALUES = SAMPLES.slice(1);

    it("scenario: A bar chart with a limit", () => {
        const { option, facts } = pictureOf(viewOf(BAR, { axes: { y: { max: 3 } } }), VALUES);

        expect(optionAt(option, "yAxis").max).toBe(3);
        expect(facts.leftOut).toEqual([]);
    });

    it("limits with no mark between them give a reason", () => {
        for (const chart of [BAR, BOX, HISTOGRAM, LINE]) {
            const view = viewOf(chart, { axes: { y: { min: 1_000, max: 2_000 } } });

            expect(deriveView(view, { table: tableOf(VALUES), trees: {} })._unsafeUnwrapErr()).toContain("y from 1000 to 2000");
        }
    });

    it.each([
        ["one value", [5], { min: 1_000, max: 2_000 }],
        ["an empty bin", [0, 0, 0, 0, 10], { min: 4, max: 6 }],
    ] as const)("limits on x with no value of a histogram give a reason, with %s", (_name, values, x) => {
        const rows = values.map((value) => ({ value }));

        const result = deriveView(viewOf(HISTOGRAM, { axes: { x } }), { table: tableOf(rows), trees: {} });

        expect(result._unsafeUnwrapErr()).toContain("no mark is inside the limits");
        expect(pictureOf(viewOf(HISTOGRAM, { axes: { x: { min: -20, max: 20 } } }), rows).facts.leftOut).toEqual([]);
    });

    it("a line on a log axis leaves out its points at 0 or less", () => {
        const rows = [1, 0, 10, 100].map((value, time) => ({ time, value }));

        const { option, facts } = pictureOf(viewOf(LINE, { axes: { y: { log: true } } }), rows);

        expect([optionAt(option, "yAxis").type, facts.leftOut]).toEqual(["log", []]);
        const [line, ...others] = drawnElements(option, drawnPolyline);
        expect(others).toEqual([]);
        expect([...(line?.shape.points ?? [])].map(Number.isFinite)).toEqual([true, true, true, false, true, true, true, true]);
    });

    it("samples that a type does not have are left out only when the view asks for them", () => {
        for (const chart of [HISTOGRAM, LINE]) {
            const leftOut = [true, false].map((samples) => pictureOf(viewOf(chart, { look: { samples } }), VALUES).facts.leftOut);

            expect(leftOut).toEqual([["look"], []]);
        }
    });

    it("a limit inside a bar and inside a box draws them", () => {
        for (const chart of [BAR, BOX]) expect(pictureOf(viewOf(chart, { axes: { y: { min: 2.5, max: 2.6 } } }), VALUES).facts.leftOut).toEqual([]);
    });

    it("scenario: A histogram with a log scale and a limit", () => {
        const { option, facts } = pictureOf(viewOf(HISTOGRAM, { axes: { x: { log: true }, y: { max: 3 } } }), VALUES);

        expect([optionAt(option, "xAxis").type, optionAt(option, "yAxis").max]).toEqual(["value", 3]);
        expect(facts.leftOut).toEqual(["axes"]);
    });

    it("scenario: A box plot with a value of 0 on a log axis", () => {
        const log = { axes: { y: { log: true } } };
        const positive = pictureOf(viewOf(BOX, log), VALUES);
        const zero = pictureOf(viewOf(BOX, log), [...VALUES, { arm: "control", value: 0 }]);

        expect([optionAt(positive.option, "yAxis").type, positive.facts.leftOut]).toEqual(["log", []]);
        expect([optionAt(zero.option, "yAxis").type, zero.facts.leftOut]).toEqual(["value", ["axes"]]);
    });

    it("scenario: A line with a radius", () => {
        const { option, facts } = pictureOf(viewOf(LINE, { look: { pointSize: 4, hideGrid: true, opacity: 0.4 } }), VALUES);

        expect([optionAt(option, "xAxis"), optionAt(option, "yAxis")].map((axis) => optionAt(axis, "splitLine").show)).toEqual([false, false]);
        expect(optionAt(seriesOf(option)[0] ?? {}, "lineStyle").opacity).toBe(0.4);
        expect(facts.leftOut).toEqual(["look"]);
    });

    it.each([
        ["a bar chart", { ...BAR, group: "batch" }],
        ["a line", { ...LINE, group: "batch" }],
        ["a histogram", { ...HISTOGRAM, group: "batch" }],
        ["a box plot", { ...BOX, group: "batch" }],
    ] as const)("the text size, a limit, and a label of %s", (_name, chart) => {
        const more = { look: { textSize: "large" }, axes: { y: { max: 50 } }, labels: { top: 3 } } as const;

        const { option, facts } = pictureOf(viewOf(chart, more), VALUES);

        const [axis] = isUnknownArray(option.xAxis) ? option.xAxis : [option.xAxis];
        expect(optionAt(optionAt({ axis }, "axis"), "axisLabel").fontSize).toBe(15);
        expect(optionAt(option, "yAxis").max).toBe(50);
        expect(facts.leftOut).toEqual(["labels"]);
        expect(renderChartSvg(echarts, option, chartPageSize(320))._unsafeUnwrap()).not.toContain("NaN");
    });

    it("scenario: A hidden group of bars", () => {
        const chart = { ...BAR, group: "batch" } as const;
        const all = appOf(viewOf(chart), VALUES);
        const some = appOf(viewOf(chart, { look: { hiddenGroups: ["a"] } }), VALUES);

        const drawnRows = some.rows.flatMap((held) => (held === undefined ? [] : [...held].flatMap((mark) => (typeof mark === "number" ? [mark] : [...mark]))));
        expect(new Set(drawnRows.map((row) => VALUES[row]?.batch))).toEqual(new Set(["b"]));
        for (const [index, series] of seriesOf(some.option).entries())
            if (series.name === "a") expect([itemCount(series), [...(some.rows[index] ?? [])], series.markLine]).toEqual([0, [], undefined]);
        expect(some.colors.get("b")).toBe(all.colors.get("b"));
        const color = all.colors.get("b");
        expect(drawnBars(all.option, color)).toHaveLength(1);
        expect(drawnBars(some.option, color).map(({ x, width }) => [x, width])).toEqual(drawnBars(all.option, color).map(({ x, width }) => [x, width]));
        expect(some.facts.groups).toEqual(all.facts.groups);
    });

    it.each([
        ["a box plot", { ...BOX, group: "batch" }],
        ["a histogram", { ...HISTOGRAM, group: "batch" }],
        ["a line", { ...LINE, group: "batch" }],
    ] as const)("a hidden group leaves %s", (_name, chart) => {
        const { option, rows } = appOf(viewOf(chart, { look: { hiddenGroups: ["a"] } }), VALUES);

        for (const [index, series] of seriesOf(option).entries())
            if (series.name === "a") expect([itemCount(series), [...(rows[index] ?? [])], series.markLine]).toEqual([0, [], undefined]);
        expect(seriesOf(option).some(({ name, data }) => name === "b" && (data instanceof Float64Array || optionList(data).length > 0))).toBe(true);
    });

    it("the app draws the boxes and the bars in the colors of the picture", () => {
        for (const chart of [BOX, { ...BOX, group: "batch" }, BAR, { ...BAR, group: "batch" }, { ...LINE, group: "batch" }, { ...HISTOGRAM, group: "batch" }]) {
            const paint = (option: EchartOption): string[] => {
                const { legend: _legend, tooltip: _tooltip, ...rest } = option;
                const svg = renderChartSvg(echarts, rest, chartPageSize(320))._unsafeUnwrap();
                // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the test reads the colors of a drawn SVG, which has no parser here.
                return [...new Set([...svg.matchAll(/(?:fill|stroke)="(#[0-9a-f]{6}|rgb[^"]*)"/g)].map(([, color]) => color ?? ""))].sort();
            };

            expect(paint(appOf(viewOf(chart), VALUES).option)).toEqual(paint(pictureOf(viewOf(chart), VALUES).option));
        }
    });
});

describe("the genes of an oncoprint", () => {
    const ONCOPRINT = { type: "oncoprint", x: "sample", y: "gene", value: "class" } as const;
    /** Gene `G<n>` has a mutation in `n` of 90 samples. */
    const cohort = (genes: number): ChartRow[] => [
        ...Array.from({ length: 90 }, (_, sample) => ({ sample: `S${String(sample)}`, gene: "G1" })),
        ...Array.from({ length: genes }, (_, gene) =>
            Array.from({ length: gene + 1 }, (_, sample) => ({ sample: `S${String(sample)}`, gene: `G${String(gene + 1)}`, class: "Silent" })),
        ).flat(),
    ];
    const drawnGenes = (option: EchartOption): unknown => optionArray(option, "yAxis")[0]?.data;
    const drawn = (chart: TableInput["chart"], rows: readonly ChartRow[]) => {
        const { option, facts } = pictureOf(viewOf(chart), rows);
        return { genes: drawnGenes(option), cut: facts.cut };
    };

    it("are the 30 most altered ones of more than 60, the most altered first", () => {
        const { genes, cut } = drawn(ONCOPRINT, cohort(61));
        expect(genes).toEqual(Array.from({ length: 30 }, (_, place) => `G${String(61 - place)}`));
        expect(cut).toBe("the 30 most altered of 61 genes");
    });

    it("that tie stand by their names, and the axis says how many show", () => {
        const rows = Array.from({ length: 61 }, (_, gene) => ({ sample: "S1", gene: `G${String(99 - gene)}`, class: "Silent" }));
        const { option } = pictureOf(viewOf(ONCOPRINT), rows);
        expect(drawnGenes(option)).toEqual(Array.from({ length: 30 }, (_, place) => `G${String(39 + place)}`));
        expect(optionArray(option, "xAxis")[0]?.name).toBe("sample (n = 1), the 30 most altered of 61 genes");
    });

    it("are all of them up to 60, the most altered first", () => {
        const { genes, cut } = drawn(ONCOPRINT, cohort(60));
        expect(genes).toEqual(Array.from({ length: 60 }, (_, place) => `G${String(60 - place)}`));
        expect(cut).toBeUndefined();
    });

    it("are the named ones in their order, with each sample in the shares", () => {
        const view = viewOf({ ...ONCOPRINT, genes: ["G9", "TP53", "G61"] });
        const { option, facts } = pictureOf(view, cohort(61));
        expect(drawnGenes(option)).toEqual(["G9", "TP53", "G61"]);
        expect(facts.cut).toBe("2 of 61 genes, and 1 with no alteration in the table");
        const shares = seriesOf(option).find(({ xAxisIndex, type }) => type === "bar" && xAxisIndex === 2);
        expect(shares?.data).toMatchObject([{ value: 9 / 90 }, { value: 0 }, { value: 61 / 90 }]);
        expect(drawnGenes(appOf(view, cohort(61)).option)).toEqual(["G9", "TP53", "G61"]);
    });

    it("are refused with the count that fits when a cohort has too many samples for the named ones", () => {
        const rows = Array.from({ length: 2_000 }, (_, sample) => ({ sample: `S${String(sample)}`, gene: "G0", class: "Silent" }));
        const view = viewOf({ ...ONCOPRINT, genes: Array.from({ length: 60 }, (_, gene) => `G${String(gene)}`) });
        expect(deriveView(view, { table: tableOf(rows), trees: {} })._unsafeUnwrapErr()).toBe(
            "The oncoprint of 2000 samples holds 50 genes at most, and the chart names 60.",
        );
    });

    it("of a report stay as they are", () => {
        expect(drawnGenes(reportOf(ONCOPRINT, cohort(61)))).toHaveLength(61);
    });

    it("of a new report block are the ones that the block states", () => {
        const { type, ...encoding } = ONCOPRINT;
        const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
        const genesOf = (genes: ChartBlock["genes"]) =>
            drawnGenes(deriveChartOption({ kind: "chart", id: "figure", binding, chartType: type, encoding, genes }, cohort(61))._unsafeUnwrap());
        expect(genesOf("most altered")).toEqual(Array.from({ length: 30 }, (_, place) => `G${String(61 - place)}`));
        expect(genesOf(["G2", "G60"])).toEqual(["G2", "G60"]);
    });

    it("of a report block keep the order that the block names", () => {
        const { type, y, ...encoding } = ONCOPRINT;
        const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
        const rows = cohort(9).map((row) => ({ ...row, rank: Number(String(row.gene).slice(1)) }));
        const named = { ...encoding, y: { column: y, orderBy: "rank", order: "asc" as const } };
        const option = deriveChartOption(
            { kind: "chart", id: "figure", binding, chartType: type, encoding: named, genes: "most altered" },
            rows,
        )._unsafeUnwrap();
        expect(drawnGenes(option)).toEqual(Array.from({ length: 9 }, (_, place) => `G${String(place + 1)}`));
    });

    it.each([[[]], [Array.from({ length: 61 }, (_, i) => `G${String(i)}`)], [["G1", "G1"]]])("are 1 to 60 different names", (genes) => {
        expect(ViewSchema.safeParse({ kind: "table", source: { path: "a.csv" }, chart: { ...ONCOPRINT, genes } }).success).toBe(false);
    });
});
