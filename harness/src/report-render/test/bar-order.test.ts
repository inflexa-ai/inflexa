/** The order of the bars: the order of the rows, which a view changes with its sort, and a report with its row bound. */

import { describe, expect, it } from "bun:test";
import type { Result } from "neverthrow";

import type { ChartBlock } from "../../contracts/report-blocks.js";
import type { RowBound } from "../../contracts/report-reference.js";
import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { readArtifactTable } from "../../report-model/reference-read.js";
import { deriveChartOption, type ChartRow, type EchartOption } from "../chart.js";
import { shortText } from "../view-facts.js";
import { viewTable } from "../view-rows.js";
import { workbenchChart, type WorkbenchChart } from "../workbench-chart.js";
import { optionOf, seriesOf } from "./options.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;
type ViewBar = Extract<NonNullable<TableInput["chart"]>, { type: "bar" }>;
type Sort = NonNullable<NonNullable<TableInput["table"]>["sort"]>;

const GENES: ChartRow[] = [
    { gene: "IL6", fold: 2.1, low: 2, high: 2.2, arm: "B", padj: 0.02 },
    { gene: "TP53", fold: 5.4, low: 5, high: 6, arm: "A", padj: 0.001 },
    { gene: "EGFR", fold: -1.2, low: -2, high: -1, arm: "A", padj: 0.04 },
    { gene: "MYC", fold: 3.8, low: 3, high: 4, arm: "B", padj: 0.01 },
];
const IN_FILE = ["IL6", "TP53", "EGFR", "MYC"];
const BY_FOLD = ["TP53", "MYC", "IL6", "EGFR"];
const FOLD_DOWN: Sort = [{ column: "fold", descending: true }];

function inView(sort: Sort, chart: Partial<ViewBar> = {}, rows: readonly ChartRow[] = GENES, hiddenGroups: (string | null)[] = []): WorkbenchChart {
    return builtView(sort, chart, rows, hiddenGroups)._unsafeUnwrap();
}

function builtView(sort: Sort, chart: Partial<ViewBar>, rows: readonly ChartRow[], hiddenGroups: (string | null)[] = []): Result<WorkbenchChart, string> {
    const view = ViewSchema.parse({
        kind: "table",
        source: { path: "a.csv" },
        chart: { type: "bar", x: "gene", y: "fold", ...chart },
        table: { sort },
        look: { hiddenGroups },
    });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    const table = viewTable([...new Set(rows.flatMap((row) => Object.keys(row)))], rows, false);
    return workbenchChart({ ...view, chart: view.chart }, { table, trees: {} }, { widthPx: 600, heightPx: 400 });
}

/** The categories of an axis. The points of the samples have an axis of their own after it. */
function barsOf(option: EchartOption, name: "xAxis" | "yAxis" = "xAxis"): unknown {
    const axis = option[name];
    return optionOf(isUnknownArray(axis) ? axis[0] : axis).data;
}

describe("the bars of a view", () => {
    it("keep the order of the rows when the view has no sort", () => {
        expect(barsOf(inView([]).option)).toEqual(IN_FILE);
    });

    it("take the sort of the view, in each form of the chart", () => {
        expect(barsOf(inView(FOLD_DOWN).option)).toEqual(BY_FOLD);
        expect(barsOf(inView([{ column: "fold" }]).option)).toEqual([...BY_FOLD].reverse());
        expect(barsOf(inView([{ column: "gene" }]).option)).toEqual(["EGFR", "IL6", "MYC", "TP53"]);
        expect(barsOf(inView(FOLD_DOWN, { orientation: "horizontal" }).option, "yAxis")).toEqual(BY_FOLD);
        expect(barsOf(inView(FOLD_DOWN, { low: "low", high: "high" }).option)).toEqual(BY_FOLD);
    });

    it("sort by the second key inside the first one", () => {
        expect(barsOf(inView([{ column: "arm" }, { column: "fold", descending: true }], { group: "arm" }).option)).toEqual(["TP53", "EGFR", "MYC", "IL6"]);
    });

    it("stand at the row that comes first when a bar has more rows, and the groups and the rows of each bar stay", () => {
        const rows = [...GENES, { gene: "EGFR", fold: 9, arm: "B" }, { gene: "IL6", fold: 2, arm: "A" }];
        for (const chart of [{}, { group: "arm" }]) {
            const [plain, sorted] = [inView([], chart, rows), inView(FOLD_DOWN, chart, rows)];
            expect(barsOf(sorted.option)).toEqual(["EGFR", "TP53", "MYC", "IL6"]);
            expect([...sorted.colors]).toEqual([...plain.colors]);
            expect(sorted.facts.groups).toEqual(plain.facts.groups);
        }
        expect(inView(FOLD_DOWN, { group: "arm" }).rows).toEqual(inView([], { group: "arm" }).rows);
    });

    it("come last with no value in the sorted column, also when the sort goes up", () => {
        const rows = [{ gene: "NONE", fold: "" }, { fold: 7, gene: "" }, ...GENES];
        for (const sort of [FOLD_DOWN, [{ column: "fold" }]]) {
            const bars = barsOf(inView(sort, {}, rows).option);
            expect(isUnknownArray(bars) ? bars.slice(-2) : bars).toEqual(["NONE", "No group"]);
        }
    });

    it("do not stand at a row that draws no bar", () => {
        const rows = [
            { gene: "A", fold: "", low: 1, high: 9 },
            { gene: "A", fold: 1, low: 0, high: 2 },
            { gene: "B", fold: 4, low: 3, high: 5 },
        ];
        expect(barsOf(inView([{ column: "high", descending: true }], { low: "low", high: "high" }, rows).option)).toEqual(["B", "A"]);
    });

    it("do not stand at a row of a hidden group", () => {
        const rows = [
            { gene: "A", fold: 9, arm: "x" },
            { gene: "A", fold: 1, arm: "y" },
            { gene: "B", fold: 5, arm: "y" },
            { gene: "C", fold: 8, arm: "" },
            { gene: "C", fold: 2, arm: "y" },
        ];
        expect(barsOf(inView(FOLD_DOWN, { group: "arm" }, rows).option)).toEqual(["A", "C", "B"]);
        expect(barsOf(inView(FOLD_DOWN, { group: "arm" }, rows, ["x", null]).option)).toEqual(["B", "C", "A"]);
        // An app hides a group by the name that the facts give, and they cut a long one.
        const long = "x".repeat(300);
        const longRows = rows.map((row) => (row.arm === "x" ? { ...row, arm: long } : row));
        for (const name of [long, shortText(long)]) expect(barsOf(inView(FOLD_DOWN, { group: "arm" }, longRows, [name, null]).option)).toEqual(["B", "C", "A"]);
    });

    it("stand in the order of the rows that decide when two bars tie", () => {
        const rows = [
            { gene: "A", fold: 1 },
            { gene: "B", fold: 5 },
            { gene: "A", fold: 5 },
        ];
        expect(barsOf(inView(FOLD_DOWN, {}, rows).option)).toEqual(["B", "A"]);
    });

    it("refuse a column that the file lacks, whatever its name is", () => {
        for (const y of ["fold 2", "bar rank"]) expect(builtView([{ column: "gene" }], { y }, GENES).isErr()).toBe(true);
    });

    it("take the order of the table for texts with numbers, for a mix of both, and for infinite values", () => {
        const texts = ["Day 10", "10", "Day 2", "9", "1e2", "x"].map((gene) => ({ gene, fold: 1 }));
        expect(barsOf(inView([{ column: "gene" }], {}, texts).option)).toEqual(["1e2", "9", "10", "Day 2", "Day 10", "x"]);
        const infinite = ["1", "Inf", "-Inf", "2", "Inf"].map((gene) => ({ gene, fold: 1 }));
        expect(barsOf(inView([{ column: "gene", descending: true }], {}, infinite).option)).toEqual([Infinity, 2, 1, -Infinity]);
    });

    it("keep the values of a column whatever its name is", () => {
        for (const y of ["bar rank", "bar rank ", "\0bar rank"]) {
            const rows = GENES.map(({ gene, fold }): ChartRow => ({ gene: gene ?? "", [y]: fold ?? "", "bar rank": fold ?? "" }));
            const sorted = inView([{ column: y, descending: true }], { y }, rows);
            expect(barsOf(sorted.option)).toEqual(BY_FOLD);
            expect(seriesOf(sorted.option)[0]?.data).toEqual(seriesOf(inView([], { y }, rows).option)[0]?.data);
        }
    });

    it("keep the order of the rows for a sort by a column that the chart does not read", () => {
        expect(barsOf(inView([{ column: "padj" }]).option)).toEqual(IN_FILE);
    });
});

describe("the bars of a report", () => {
    const block = (rowBound?: RowBound): ChartBlock & { binding: { kind: "artifact-table" } } => ({
        kind: "chart",
        id: "bars",
        binding: { kind: "artifact-table", path: "a.csv", hash: "none:0", rowBound },
        chartType: "bar",
        encoding: { x: "gene", y: "fold" },
    });
    /** The rows that the block holds after its resolution, and then the chart of these rows. */
    function inReport(rowBound?: RowBound): unknown {
        const made = block(rowBound);
        const table = readArtifactTable(made.binding, GENES)._unsafeUnwrap();
        if (table.type !== "table") throw new Error("the test needs a table");
        return barsOf(deriveChartOption(made, table.rows)._unsafeUnwrap());
    }

    it("are in the order of the value that took the top rows", () => {
        expect(inReport({ column: "fold", count: 3 })).toEqual(["TP53", "MYC", "IL6"]);
        expect(inReport({ column: "padj", count: 2, order: "asc" })).toEqual(["TP53", "MYC"]);
    });

    it("are in the order of the rows when the block takes no top rows, and the render sorts none", () => {
        expect(inReport()).toEqual(IN_FILE);
        expect(barsOf(deriveChartOption(block({ column: "fold", count: 4 }), GENES)._unsafeUnwrap())).toEqual(IN_FILE);
    });
});
