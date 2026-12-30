import { describe, expect, it } from "bun:test";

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

describe("charts from raw observations", () => {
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
        expect(statisticsOf(draw({ ...ROC, positive: "0" }, rows).facts)).toMatchObject({ positive: "0", auc: 0.125 });
        expect(columnSvgs(chart.option).single).toContain("AUC = 0.875");
    });

    it("refuses a missing positive class, one class, and more than two classes", () => {
        const oneClass = [{ score: 2, outcome: 1 }];
        expect(refusal({ ...ROC, positive: "2" }, oneClass)).toContain('the positive class "2" has no row with a finite score');
        expect(refusal(ROC, oneClass)).toContain("ROC needs exactly two classes");
        expect(refusal(ROC, [...oneClass, { score: 1, outcome: 0 }, { score: 0, outcome: 2 }])).toContain("ROC needs exactly two classes");
    });

    it("maps filtered, unsorted QQ points and ties back to the file", () => {
        const rows = [
            { p: 0.9, keep: 0 },
            { p: 0.5, keep: 1 },
            { p: 0.02, keep: 1 },
            { p: 0, keep: 1 },
            { p: 0.02, keep: 1 },
            { p: 1, keep: 1 },
            { p: -0.5, keep: 1 },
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
        const index = series.findIndex(({ name }) => name === "a");
        expect(chart.seriesRows[index]).toEqual([Uint32Array.of(2, 3), Uint32Array.of(0)]);
        expect(chart.seriesGroups[index]).toBe("a");
        expect(statisticsOf(chart.facts)).toEqual({ kind: "line", used: 5, leftOut: 2 });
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
        expect(change(QQ, { ...QQ, p: "adjusted" })).toEqual({ x: free, y: free });
        expect(change(ROC, { ...ROC, positive: "0" })).toEqual({ x: free, y: free });
        expect(change(LINE, { type: "line", x: "day", y: "value", group: "arm" })).toEqual({ x, y: free });
    });
});
