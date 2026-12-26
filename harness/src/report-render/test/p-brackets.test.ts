import { beforeAll, describe, expect, it } from "bun:test";
import { z } from "zod";

import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { loadChartRuntime, type ChartRuntime } from "../chart-export.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { deriveView, type ViewTables } from "../derive-view.js";
import { exportOption } from "../chart-renderers.js";
import { CHART_EXPORT_SIZES } from "../design.js";
import { P_BRACKETS } from "../p-brackets.js";
import { viewTable, type ChartView, type ViewTable } from "../view-rows.js";
import { workbenchChart } from "../workbench-chart.js";
import { coveredNames, drawnLayout } from "./drawn-layout.js";
import { optionAt, optionList, seriesOf } from "./options.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;

const PAGE = { widthPx: 600, heightPx: 400 };
const TESTS = { dataPath: "/a1/runs/r1/T1S1/output/tests.csv", first: "group1", second: "group2", p: "p.adj" } as const;
const BOX = { type: "box", x: "arm", y: "value", tests: TESTS } as const;
const BAR = { ...BOX, type: "bar" } as const;
const GROUPED = { ...BOX, group: "dose", tests: { ...TESTS, category: "arm" } } as const;

/** Six values for each of three arms, half of them of each dose. The values of `b` are the highest ones. */
const VALUES: readonly ChartRow[] = ["a", "b", "c"].flatMap((arm, i) =>
    [1, 2, 3, 4, 5, 6].map((value) => ({ arm, dose: value % 2 === 0 ? "low" : "high", value: value + (i === 1 ? 20 : 0), gene: "TP53" })),
);
const testOf = (group1: string, group2: string, p: string | number, more: ChartRow = {}): ChartRow => ({ group1, group2, "p.adj": p, ...more });

function viewOf(chart: TableInput["chart"], more: Partial<TableInput> = {}): ChartView {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart, ...more });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const tableOf = (rows: readonly ChartRow[], hasTypes = true): ViewTable => viewTable([...new Set(rows.flatMap((row) => Object.keys(row)))], rows, hasTypes);
const tablesOf = (tests: readonly ChartRow[], rows = VALUES): ViewTables => ({ table: tableOf(rows), trees: {}, tests: tableOf(tests, false) });

const segment = z.tuple([z.object({ coord: z.tuple([z.number(), z.number()]) }), z.object({ coord: z.tuple([z.number(), z.number()]) })]);

type Bracket = { readonly text: string; readonly from: number; readonly to: number; readonly y: number };

/** Each bracket of an option: the longest line of it is flat, and the two others go down from its ends. */
function bracketsOf(option: EchartOption): Bracket[] {
    const [series] = seriesOf(option).filter(({ id }) => id === P_BRACKETS);
    if (series === undefined) return [];
    const texts = optionList(series.data)
        .map((item) => optionAt({ item }, "item"))
        .filter(({ name }) => name !== undefined);
    const flat = z
        .array(segment)
        .parse(optionAt(series, "markLine").data)
        .filter(([from, to]) => from.coord[1] === to.coord[1]);
    expect(flat).toHaveLength(texts.length);
    return flat.map(([from, to], index) => ({ text: z.string().parse(texts[index]?.name), from: from.coord[0], to: to.coord[0], y: from.coord[1] }));
}

const pictureOf = (view: ChartView, tables: ViewTables) => deriveView(view, tables)._unsafeUnwrap();
const appOf = (view: ChartView, tables: ViewTables) => workbenchChart(view, tables, PAGE)._unsafeUnwrap();

let echarts: ChartRuntime;
beforeAll(async () => {
    echarts = await loadChartRuntime();
});

describe("the p values over a plot", () => {
    it.each([
        ["a box plot", BOX],
        ["a bar chart of means", BAR],
    ] as const)("scenario: Two conditions, on %s", (_name, chart) => {
        const tables = tablesOf([testOf("a", "b", 0.003)]);

        for (const { option, facts } of [pictureOf(viewOf(chart), tables), appOf(viewOf(chart), tables)]) {
            const [bracket, ...others] = bracketsOf(option);
            expect(others).toEqual([]);
            expect(bracket).toMatchObject({ text: "p = 0.003", from: 0, to: 1 });
            expect(facts.leftOut).toEqual([]);
        }
    });

    it("the app gets no rows for a bracket, and each other series keeps its rows", () => {
        const [bare, app] = [appOf(viewOf({ ...BOX, tests: undefined }), tablesOf([])), appOf(viewOf(BOX), tablesOf([testOf("a", "b", 0.003)]))];

        expect(app.rows).toStrictEqual([...bare.rows, undefined]);
        expect(app.rows).toHaveLength(seriesOf(app.option).length);
        expect(app.colors).toEqual(bare.colors);
    });

    it("scenario: Two groups in one category", () => {
        const [bracket] = bracketsOf(pictureOf(viewOf(GROUPED), tablesOf([testOf("high", "low", 0.04, { arm: "b" })])).option);

        expect(bracket?.text).toBe("p = 0.04");
        expect(bracket?.from).toBeGreaterThan(0.5);
        expect(bracket?.from).toBeLessThan(1);
        expect(bracket?.to).toBeCloseTo(2 - (bracket?.from ?? 0), 5);
    });

    it("scenario: Tests that overlap", () => {
        const tests = [testOf("a", "b", 0.001), testOf("b", "c", 0.02), testOf("a", "c", 0.5)];
        for (const chart of [BOX, BAR]) {
            const { option } = pictureOf(viewOf(chart), tablesOf(tests));

            const brackets = bracketsOf(option);
            expect(new Set(brackets.map(({ y }) => y)).size).toBe(3);
            const layout = drawnLayout(echarts, option, { widthPx: 760, heightPx: 320 });
            expect(coveredNames(layout, ["p = 0.001", "p = 0.02", "p = 0.5"])).toEqual([]);
            expect(new Set(layout.texts.map(({ text }) => text).filter((text) => text.startsWith("p ")))).toEqual(
                new Set(["p = 0.001", "p = 0.02", "p = 0.5"]),
            );
            expect(Math.min(...layout.texts.filter(({ text }) => text.startsWith("p ")).map(({ box }) => box.bottom))).toBeGreaterThanOrEqual(0);
        }
    });

    it("a bracket is over each value between its ends", () => {
        const [bracket] = bracketsOf(pictureOf(viewOf(BOX), tablesOf([testOf("a", "c", 0.5)])).option);

        expect(bracket?.y).toBeGreaterThan(26);
    });

    it("a bracket is over the whisker of its own bar, also when two bars have one mean", () => {
        const rows = Object.entries({ a: [9, 10, 11], b: [0, 10, 20], c: [9, 10, 11] }).flatMap(([arm, values]) => values.map((value) => ({ arm, value })));
        const heightOf = (first: string, second: string): number =>
            bracketsOf(pictureOf(viewOf(BAR, { look: { samples: false } }), tablesOf([testOf(first, second, 0.01)], rows)).option)[0]?.y ?? 0;

        // The whiskers end at 11, 20, and 11.
        expect(heightOf("a", "b")).toBeGreaterThan(20);
        expect(heightOf("b", "c")).toBeGreaterThan(20);
    });

    it("a test of two categories stands over all their groups", () => {
        const { option } = pictureOf(viewOf({ ...GROUPED, tests: TESTS }), tablesOf([testOf("a", "c", 0.01)]));

        expect(bracketsOf(option)).toMatchObject([{ from: 0, to: 2 }]);
    });

    it("the texts are apart in each export", () => {
        const tests = [testOf("a", "b", 0.001), testOf("b", "c", 0.02), testOf("a", "c", 0.5)];
        const { option } = pictureOf(viewOf(BOX), tablesOf(tests));

        for (const { widthPx, heightPx, textPx, theme } of Object.values(CHART_EXPORT_SIZES)) {
            const layout = drawnLayout(echarts, exportOption(option, textPx, widthPx, heightPx), { widthPx, heightPx, theme });

            expect(layout.texts.flatMap(({ text }) => (text.startsWith("p ") ? [text] : [])).sort()).toEqual(["p = 0.001", "p = 0.02", "p = 0.5"]);
            expect(coveredNames(layout, ["p = 0.001", "p = 0.02", "p = 0.5"])).toEqual([]);
        }
    });

    it("a log axis gives each bracket the same step in the logarithm", () => {
        const tests = [testOf("a", "b", 0.001), testOf("b", "c", 0.02), testOf("a", "c", 0.5)];

        const { option, facts } = pictureOf(viewOf(BOX, { axes: { y: { log: true } } }), tablesOf(tests));

        const [first = 0, second = 0, third = 0] = bracketsOf(option)
            .map(({ y }) => Math.log10(y))
            .sort((a, b) => a - b);
        expect(third - second).toBeCloseTo(second - first, 5);
        expect(facts.leftOut).toEqual([]);
    });

    it("a stored p value of 0 prints the bound of the table", () => {
        const textsOf = (...tests: ChartRow[]): string[] => bracketsOf(pictureOf(viewOf(BOX), tablesOf(tests)).option).map(({ text }) => text);

        expect(textsOf(testOf("a", "b", 0), testOf("b", "c", 0.001)).sort()).toEqual(["p < 0.001", "p = 0.001"]);
        expect(textsOf(testOf("a", "b", 0), testOf("b", "c", 0.0004)).sort()).toEqual(["p < 0.0004", "p = 0.0004"]);
        expect(textsOf(testOf("a", "b", 0))).toEqual(["p ≈ 0"]);
    });

    it("a hidden group, a group that the plot does not show, and a missing p value draw nothing", () => {
        const tests = [testOf("high", "low", 0.01, { arm: "a" }), testOf("high", "none", 0.02, { arm: "a" }), testOf("high", "low", "NA", { arm: "b" })];
        const some = pictureOf(viewOf(GROUPED), tablesOf(tests));
        const hidden = pictureOf(viewOf(GROUPED, { look: { hiddenGroups: ["low"] } }), tablesOf(tests));

        expect(bracketsOf(some.option).map(({ text }) => text)).toEqual(["p = 0.01"]);
        expect([bracketsOf(hidden.option), hidden.facts.leftOut]).toEqual([[], ["tests"]]);
    });
});

describe("a p value is true for the drawn rows", () => {
    it("a test of two categories does not draw while a group of the plot is hidden", () => {
        const [chart, tables] = [{ ...GROUPED, tests: TESTS } as const, tablesOf([testOf("a", "c", 0.01)])];
        const hiding = (name: string) => pictureOf(viewOf(chart, { look: { hiddenGroups: [name] } }), tables);

        expect([bracketsOf(hiding("low").option), hiding("low").facts.leftOut]).toEqual([[], ["tests"]]);
        expect(bracketsOf(hiding("no such group").option)).toHaveLength(1);
    });

    const GENES = ["TP53", ...Array.from({ length: 999 }, (_, i) => `G${String(i)}`)];
    const ofGenes = GENES.map((gene, i) => testOf("a", "b", (i + 1) / 2_000, { gene }));

    it("scenario: The tests of one gene", () => {
        const view = viewOf(BOX, { filters: [{ kind: "set", column: "gene", values: ["TP53"] }] });

        expect(bracketsOf(pictureOf(view, tablesOf(ofGenes)).option).map(({ text }) => text)).toEqual(["p = 0.0005"]);
    });

    it.each([
        ["scenario: No filter of the gene", viewOf(BOX), tablesOf(ofGenes)],
        [
            "scenario: A sample that the person leaves out",
            viewOf(BOX, { filters: [{ kind: "rows", rows: [{ row: 0, name: "s1" }], exclude: true }] }),
            tablesOf([testOf("a", "b", 0.01)]),
        ],
        [
            "a filter of a column that the tests do not have",
            viewOf(BOX, { filters: [{ kind: "range", column: "value", from: 0, to: 30 }] }),
            tablesOf([testOf("a", "b", 0.01)]),
        ],
        [
            "a filter of another type than the column of the tests",
            viewOf(BOX, { filters: [{ kind: "text", column: "gene", test: "contains", value: "TP53" }] }),
            tablesOf([testOf("a", "b", 0.01, { gene: 7 })]),
        ],
        [
            "a filter of a region",
            viewOf(BOX, {
                filters: [{ kind: "region", region: { kind: "box", x: { column: "value", from: 0, to: 30 }, y: { column: "value", from: 0, to: 30 } } }],
            }),
            tablesOf([testOf("a", "b", 0.01, { value: 1 })]),
        ],
        ["bars of one row", viewOf(BAR), tablesOf([testOf("a", "b", 0.01)], [VALUES[0] ?? {}, VALUES[6] ?? {}])],
        ["a pair in both orders", viewOf(BOX), tablesOf([testOf("a", "b", 0.01), testOf("b", "a", 0.02)])],
        ["a limit under the bracket", viewOf(BOX, { axes: { y: { max: 26 } } }), tablesOf([testOf("a", "b", 0.01)])],
        ["no table of the tests", viewOf(BOX), { table: tableOf(VALUES), trees: {} }],
    ] as const)("%s", (_name, view, tables) => {
        const { option, facts } = pictureOf(view, tables);

        expect(bracketsOf(option)).toEqual([]);
        expect(facts.leftOut).toEqual(["tests"]);
    });

    it("200 tests can be left, and not one more", () => {
        const drawnOf = (others: number): number => {
            const tests = [testOf("a", "b", 0.01), ...Array.from({ length: others }, (_, i) => testOf("a", `gone ${String(i)}`, 0.5))];
            return bracketsOf(pictureOf(viewOf(BOX), tablesOf(tests)).option).length;
        };

        expect([drawnOf(199), drawnOf(200)]).toEqual([1, 0]);
    });

    it("brackets that take more than half of the plot do not draw", () => {
        const arms = Array.from({ length: 12 }, (_, i) => `arm ${String(i)}`);
        const rows = arms.flatMap((arm) => [1, 2, 3, 4, 5].map((value) => ({ arm, value })));
        const tests = arms.flatMap((first, i) => arms.slice(i + 1).map((second) => testOf(first, second, 0.01)));

        const { option, facts } = pictureOf(viewOf(BOX), tablesOf(tests, rows));

        expect([bracketsOf(option), facts.leftOut]).toEqual([[], ["tests"]]);
    });
});

describe("a wrong table of tests", () => {
    it.each([
        ["scenario: A column of logarithms", 4.2],
        ["a p value under 0", -0.1],
        ["a text", "<0.001"],
        ["a text that only a program reads as a number", "0x1"],
    ])("%s gives a reason", (_name, p) => {
        const reason = deriveView(viewOf(BOX), tablesOf([testOf("a", "b", 0.01), testOf("b", "c", p)]))._unsafeUnwrapErr();

        expect(reason).toContain("p.adj");
        expect(reason).toContain(String(p));
    });

    it("a table with no such column gives a reason", () => {
        const reason = deriveView(viewOf(BOX), tablesOf([{ group1: "a", group2: "b", padj: 0.01 }]))._unsafeUnwrapErr();

        expect(reason).toContain("no column p.adj");
    });

    it("a table with no column of the category gives a reason", () => {
        const chart = { ...GROUPED, tests: { ...GROUPED.tests, category: "cell type" } };

        expect(deriveView(viewOf(chart), tablesOf([testOf("high", "low", 0.01)]))._unsafeUnwrapErr()).toContain("no column cell type");
    });

    it("scenario: A p value that the test did not give", () => {
        const { option } = pictureOf(viewOf(BOX), tablesOf([testOf("a", "b", "NA"), testOf("b", "c", 0.02)]));

        expect(bracketsOf(option).map(({ text }) => text)).toEqual(["p = 0.02"]);
    });
});
