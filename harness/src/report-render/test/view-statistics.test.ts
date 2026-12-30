import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { z } from "zod";

import { FileViewSchema, updateWith, ViewChartSchema, viewWith } from "../../contracts/view.js";
import { endedBy } from "../../contracts/view-ends.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import type { ChartRow } from "../chart.js";
import { deriveView } from "../derive-view.js";
import { ViewFactsSchema } from "../view-facts.js";
import { chartColumns, viewTable, type ChartView } from "../view-rows.js";
import { workbenchChart } from "../workbench-chart.js";
import { columnSvgs, optionNumberRows, pointRows, seriesOf } from "./options.js";

const ROC = { type: "roc", score: "score", class: "outcome", positive: "1" } as const;
const QQ = { type: "qq", p: "p" } as const;
const LINE = { type: "line", x: "day", y: "value", group: "arm", aggregate: "mean" } as const;

const reference = z.object({
    rows: z.array(z.record(z.string(), z.union([z.number(), z.string()]))),
    points: z.array(z.array(z.number())),
});
const references = parseJsonAs(
    readFileSync(new URL("../__fixtures__/chart-statistics.json", import.meta.url), "utf8"),
    z.object({ roc: reference.extend({ auc: z.number() }), qq: reference, line: reference }),
);

function viewOf(chart: object, members: object = {}): ChartView {
    const view = FileViewSchema.parse({ kind: "table", source: { path: "/a/rows.csv" }, chart, ...members });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

function tablesOf(rows: readonly ChartRow[]) {
    return { table: viewTable([...new Set(rows.flatMap((row) => Object.keys(row)))], rows, false), trees: {} };
}

const draw = (chart: object, rows: readonly ChartRow[]) => deriveView(viewOf(chart), tablesOf(rows))._unsafeUnwrap();
const refusal = (chart: object, rows: readonly ChartRow[]) => deriveView(viewOf(chart), tablesOf(rows))._unsafeUnwrapErr();
const statisticsOf = (facts: unknown) => parseJsonAs(JSON.stringify(facts), ViewFactsSchema).statistics;

function expectPoints(actual: readonly number[][], expected: readonly number[][]): void {
    expect(actual).toHaveLength(expected.length);
    for (const [index, point] of expected.entries()) {
        expect(actual[index]).toHaveLength(point.length);
        for (const [axis, value] of point.entries()) expect(actual[index]?.[axis]).toBeCloseTo(value, 12);
    }
}

describe("charts from raw observations", () => {
    it("agrees with scikit-learn on Wisconsin Diagnostic Breast Cancer", () => {
        const { rows, points, auc } = references.roc;
        const chart = draw({ ...ROC, positive: "malignant" }, rows);
        expectPoints(optionNumberRows(seriesOf(chart.option)[0]?.data), points);
        const fact = statisticsOf(chart.facts);
        if (fact?.kind !== "roc") throw new Error("the chart needs ROC statistics");
        expect(fact.auc).toBeCloseTo(auc, 12);
    });

    it("agrees with qqman on the Pearson correlation tests of airquality", () => {
        const { rows, points } = references.qq;
        expectPoints(optionNumberRows(seriesOf(draw(QQ, rows).option)[0]?.data), points);
    });

    it("agrees with R aggregate on ChickWeight", () => {
        const { rows, points } = references.line;
        const chart = draw({ ...LINE, x: "x", group: "group" }, rows);
        const means = seriesOf(chart.option)
            .flatMap(({ name, data }) => {
                const group = Number(z.string().parse(name));
                return optionNumberRows(data).map(([time = Number.NaN, mean = Number.NaN]) => [group, time, mean]);
            })
            .sort(([a = 0, x = 0], [b = 0, y = 0]) => a - b || x - y);
        expectPoints(means, points);
    });

    it("reads only the columns of the raw chart", () => {
        expect(chartColumns(viewOf(ROC).chart)).toEqual(["score", "outcome"]);
        expect(chartColumns(viewOf(QQ).chart)).toEqual(["p"]);
        expect(chartColumns(viewOf(LINE).chart)).toEqual(["day", "value", "arm"]);
    });

    it("requires a positive class and keeps the raw and finished fields exclusive", () => {
        const missing = ViewChartSchema.safeParse({ type: "roc", score: "score", class: "outcome" }).error?.issues[0];
        expect(missing?.path).toEqual(["positive"]);
        expect(missing?.message).toContain("positive class value");
        const sameColumn = ViewChartSchema.safeParse({ ...ROC, class: "score" }).error?.issues[0];
        expect(sameColumn?.path).toEqual(["class"]);
        expect(sameColumn?.message).toBe("Give different columns for `score` and `class`.");
        const mixed = ViewChartSchema.safeParse({ ...QQ, x: "expected", y: "observed" }).error?.issues[0];
        expect(mixed?.path).toEqual(["p"]);
        expect(mixed?.message).toContain("finished coordinates");
    });

    it("combines tied scores, uses the named numeric class, and draws the AUC", () => {
        const rows = [
            { score: 2, outcome: 0 },
            { score: 3, outcome: 1 },
            { score: 1, outcome: 0 },
            { score: 2, outcome: 1 },
            { score: "missing", outcome: 2 },
            { score: 4, outcome: "" },
        ];
        const chart = draw(ROC, rows);
        expect(optionNumberRows(seriesOf(chart.option)[0]?.data)).toEqual([
            [0, 0],
            [0, 0.5],
            [0.5, 1],
            [1, 1],
        ]);
        expect(statisticsOf(chart.facts)).toEqual({ kind: "roc", used: 4, leftOut: 2, positive: "1", auc: 0.875 });
        expect(statisticsOf(draw({ ...ROC, positive: "1.0" }, rows).facts)).toMatchObject({ positive: "1.0", auc: 0.875 });
        expect(statisticsOf(draw({ ...ROC, positive: "0" }, rows).facts)).toMatchObject({ positive: "0", auc: 0.125 });
        expect(columnSvgs(chart.option).single).toContain("AUC = 0.875");
    });

    it("refuses a missing positive class, one class, and more than two classes", () => {
        const oneClass = [{ score: 2, outcome: 1 }];
        expect(refusal({ ...ROC, positive: "2" }, oneClass)).toContain('the positive class "2" is absent, and the column "outcome" holds "1"');
        expect(refusal(ROC, oneClass)).toContain('ROC needs exactly two classes, and the column "outcome" holds "1"');
        expect(refusal(ROC, [...oneClass, { score: 1, outcome: 0 }, { score: 0, outcome: 2 }])).toContain('the column "outcome" holds "1", "0", "2"');
    });

    it("maps filtered, unsorted QQ points and ties back to the file", () => {
        const rows = [
            { p: 0.9, keep: 0 },
            { p: 0.5, keep: 1 },
            { p: 0.02, keep: 1 },
            { p: 0, keep: 1 },
            { p: 0.02, keep: 1 },
            { p: 1, keep: 1 },
            { p: "", keep: 1 },
        ];
        const view = viewOf(QQ, { filters: [{ kind: "number", column: "keep", test: "equals", value: 1 }] });
        const tables = tablesOf(rows);
        const chart = deriveView(view, tables)._unsafeUnwrap();
        const app = workbenchChart(view, tables, { widthPx: 640, heightPx: 480 })._unsafeUnwrap();
        expect(statisticsOf(chart.facts)).toEqual({ kind: "qq", used: 3, leftOut: 3 });
        expect(app.facts).toEqual(chart.facts);
        expect(pointRows(app.rows[0])).toEqual([2, 4, 1]);
        const pairs = optionNumberRows(seriesOf(chart.option)[0]?.data);
        expect(pairs[0]?.[0]).toBeCloseTo(-Math.log10(0.625 / 3.25), 12);
        expect(pairs.map(([, observed]) => observed)).toEqual([-Math.log10(0.02), -Math.log10(0.02), -Math.log10(0.5)]);
    });

    it.each([
        [10, 0.625 / 10.25],
        [11, 0.5 / 11],
    ])("uses the expected first QQ quantile with %i valid rows", (size, probability) => {
        const chart = draw(
            QQ,
            Array.from({ length: size }, () => ({ p: 0.2 })),
        );
        expect(optionNumberRows(seriesOf(chart.option)[0]?.data)[0]?.[0]).toBeCloseTo(-Math.log10(probability), 12);
    });

    it.each([-0.5, 1.5, Number.POSITIVE_INFINITY, "-Inf"])("refuses a QQ column with %s among valid p values", (p) => {
        expect(refusal(QQ, [{ p: 0.01 }, { p }])).toContain('The column "p" holds');
    });

    it("draws one mean at each x in each group and keeps its contributing rows", () => {
        const rows = [
            { day: "Day 2", value: 4, arm: "a" },
            { day: "Day 1", value: 7, arm: "b" },
            { day: "Day 1", value: 3, arm: "a" },
            { day: "Day 1", value: 5, arm: "a" },
            { day: "Day 1", value: 9, arm: "b" },
            { day: "Day 2", value: "invalid", arm: "a" },
            { day: "", value: 0, arm: "a" },
        ];
        const chart = draw(LINE, rows);
        const series = seriesOf(chart.option);
        expect(series.find(({ name }) => name === "a")?.data).toEqual([
            ["Day 1", 4],
            ["Day 2", 4],
        ]);
        expect(series.find(({ name }) => name === "b")?.data).toEqual([["Day 1", 8]]);
        expect(series.find(({ name }) => name === "b")?.showSymbol).toBe(true);
        const index = series.findIndex(({ name }) => name === "a");
        expect(chart.seriesRows[index]).toEqual([Uint32Array.of(2, 3), Uint32Array.of(0)]);
        expect(chart.seriesGroups[index]).toBe("a");
        expect(statisticsOf(chart.facts)).toEqual({ kind: "line", used: 5, leftOut: 2 });
    });

    it("retains blank groups, source labels, and palette colors after filters", () => {
        const rows = [
            { ["constructor"]: 1, value: 2, arm: "a", group: "up", keep: 1 },
            { ["constructor"]: 1, value: 4, arm: "a", group: "down", keep: 1 },
            { ["constructor"]: 1, value: 7, arm: "", group: "down", keep: 1 },
            { ["constructor"]: 1, value: 99, arm: "a", group: "up", keep: 0 },
        ];
        const view = viewOf({ ...LINE, x: "constructor" }, { filters: [{ kind: "number", column: "keep", test: "equals", value: 1 }] });
        const chart = deriveView(view, tablesOf(rows))._unsafeUnwrap();
        const series = seriesOf(chart.option);
        const arm = chart.seriesGroups.indexOf("a");
        const blank = chart.seriesGroups.indexOf(null);
        expect(optionNumberRows(series[arm]?.data)).toEqual([[1, 3]]);
        expect(optionNumberRows(series[blank]?.data)).toEqual([[1, 7]]);
        expect(chart.option.xAxis).toMatchObject({ name: "constructor" });
        const source = rows.map(({ group: _group, ...row }) => row);
        const app = workbenchChart(view, tablesOf(rows), { widthPx: 640, heightPx: 480 })._unsafeUnwrap();
        const appWithoutOtherGroup = workbenchChart(view, tablesOf(source), { widthPx: 640, heightPx: 480 })._unsafeUnwrap();
        expect(app.colors.get("a")).toBe(appWithoutOtherGroup.colors.get("a"));
    });

    it("keeps group columns named after object properties separate", () => {
        const proto = draw({ ...LINE, group: "__proto__" }, [
            { day: 1, value: 2, ["__proto__"]: "a" },
            { day: 1, value: 6, ["__proto__"]: "b" },
        ]);
        expect(proto.seriesGroups).toEqual(["a", "b"]);
        expect(seriesOf(proto.option).map(({ name, data }) => [name, optionNumberRows(data)])).toEqual([
            ["a", [[1, 2]]],
            ["b", [[1, 6]]],
        ]);
        const ctor = draw({ ...LINE, group: "constructor" }, [
            { day: 1, value: 10, ["constructor"]: "a" },
            { day: 1, value: 20, ["constructor"]: "" },
        ]);
        expect(ctor.seriesGroups).toEqual(["a", null]);
        expect(optionNumberRows(seriesOf(ctor.option)[ctor.seriesGroups.indexOf(null)]?.data)).toEqual([[1, 20]]);
    });

    it("draws the line mean without groups and refuses unusable rows", () => {
        const line = { type: "line", x: "day", y: "value", aggregate: "mean" };
        expect(
            optionNumberRows(
                seriesOf(
                    draw(line, [
                        { day: 1, value: 2 },
                        { day: 1, value: 4 },
                    ]).option,
                )[0]?.data,
            ),
        ).toEqual([[1, 3]]);
        expect(refusal(line, [{ day: 1, value: "" }])).toContain("a line of means needs a row with x and a finite y value");
        expect(refusal(QQ, [{ p: 1 }, { p: 0 }, { p: "" }])).toContain("QQ needs at least one p value strictly between 0 and 1");
    });

    it("accepts the row limit and refuses the next row", () => {
        const table = {
            columns: new Map([
                ["score", { name: "score", kind: "number" as const, values: new Float64Array(200_001) }],
                ["outcome", { name: "outcome", kind: "number" as const, values: Float64Array.from({ length: 200_001 }, (_, index) => index % 2) }],
            ]),
            rowCount: 200_000,
        };
        const accepted = deriveView(viewOf(ROC), { table, trees: {} })._unsafeUnwrap();
        expect(accepted.facts.statistics).toMatchObject({ used: 200_000, auc: 0.5 });
        const tooLong = deriveView(viewOf(ROC), { table: { ...table, rowCount: 200_001 }, trees: {} });
        expect(tooLong._unsafeUnwrapErr()).toContain("at most 200,000 matching rows");
        const qq = deriveView(viewOf({ type: "qq", p: "score" }), { table: { ...table, rowCount: 200_001 }, trees: {} });
        expect(qq._unsafeUnwrapErr()).toContain("Compute the QQ quantiles over all rows under study");
    });

    it("keeps the points of finished ROC, QQ, and line views", () => {
        const rows = [
            { x: 0, y: 0.5 },
            { x: 0, y: 0.75 },
        ];
        for (const type of ["roc", "qq", "line"]) {
            const chart = draw({ type, x: "x", y: "y" }, rows);
            expect(chart.facts.statistics).toBeUndefined();
            expect(optionNumberRows(seriesOf(chart.option)[0]?.data)).toEqual([
                [0, 0.5],
                [0, 0.75],
            ]);
        }
    });

    it("resets the settings of axes whose calculated values change", () => {
        const x = { min: 0.1, max: 0.9, log: false, title: "Previous x" };
        const y = { min: 0.2, max: 0.8, log: false, title: "Previous y" };
        const free = { min: null, max: null, log: false, title: null };
        function change(from: object, to: object) {
            const view = viewOf(from, { axes: { x, y } });
            const asked = { chart: to };
            const next = viewWith(view, updateWith("table", endedBy(view, asked), asked))._unsafeUnwrap();
            if (next.kind !== "table") throw new Error("the test needs table axes");
            return next.axes;
        }
        expect(change(QQ, { ...QQ, p: "p2" })).toEqual({ x: free, y: free });
        expect(change(ROC, { ...ROC, positive: "0" })).toEqual({ x: free, y: free });
        expect(change(LINE, { type: "line", x: "day", y: "value", group: "arm" })).toEqual({ x, y: free });
    });
});
