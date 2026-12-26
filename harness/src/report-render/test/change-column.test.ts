/** The groups of a change column (report-render spec, "The groups of a change column"). */

import { describe, expect, it } from "bun:test";

import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { CHANGE_COLORS, changeOf, inChangeOrder, isChangeColumn } from "../change-column.js";
import { deriveChart, deriveChartOption, type ChartRow, type EchartOption } from "../chart.js";
import { CHART_PALETTE, FOCUS_CHART_COLOR, MUTED_CHART_COLOR } from "../design.js";
import { chartRows, viewTable, type ViewTable } from "../view-rows.js";
import { workbenchChart, type WorkbenchChart } from "../workbench-chart.js";
import { optionArray, optionAt, optionOf, seriesOf } from "./options.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;

const [DOWN_COLOR, UP_COLOR] = CHART_PALETTE;
const WORDS = ["Up", "Down", "Not changed"];
const EFFECTS: Readonly<Record<string, number>> = { Up: 2, Down: -2 };
const IN_ORDER: [string, string][] = [
    ["Up", UP_COLOR],
    ["Down", DOWN_COLOR],
    ["Not changed", MUTED_CHART_COLOR],
];

/** Genes whose rows start at the given value, thus each value comes first one time. */
function genes(first: number, words: readonly string[] = WORDS): ChartRow[] {
    return Array.from({ length: 60 }, (_, index) => {
        const change = words[(index + first) % words.length] ?? "";
        const effect = (EFFECTS[change] ?? 0) + (index % 7) / 10;
        return { gene: `G${String(index)}`, effect, p: 0.001 * (index + 1), arm: index % 2 === 0 ? "A" : "B", change };
    });
}

const tableOf = (rows: readonly ChartRow[]): ViewTable => viewTable(["gene", "effect", "p", "arm", "change"], rows, true);

function chartOf(chart: TableInput["chart"], rows: readonly ChartRow[], filters: TableInput["filters"] = []): WorkbenchChart {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart, filters });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return workbenchChart({ ...view, chart: view.chart }, { table: tableOf(rows), trees: {} }, { widthPx: 600, heightPx: 400 })._unsafeUnwrap();
}

function reportOf(drawn: object, rows: readonly ChartRow[]): EchartOption {
    const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
    return deriveChartOption({ kind: "chart", id: "figure", binding, ...drawn }, rows)._unsafeUnwrap();
}

const namesOf = (option: EchartOption): unknown[] => [...new Set(seriesOf(option).flatMap(({ name }) => (typeof name === "string" ? [name] : [])))];

/** The name and the stated color of each entry, one time for each name. */
const colorsOf = (entries: readonly EchartOption[]): unknown[] => [
    ...new Map(entries.filter(({ type }) => type !== "custom").map((entry) => [entry.name, optionAt(entry, "itemStyle").color])),
];

const WITHOUT_UP: TableInput["filters"] = [{ kind: "set", column: "change", values: ["Up"], exclude: true }];
const POINTS = { x: "effect", y: "p", group: "change" } as const;
const VALUES = { x: "arm", y: "effect", group: "change" } as const;

describe("the groups of a change column", () => {
    const charts = [
        { type: "volcano", ...POINTS },
        { type: "scatter", ...POINTS },
        { type: "scatter", ...POINTS, label: "gene" },
        { type: "line", ...POINTS },
        { type: "histogram", x: "effect", group: "change" },
        { type: "histogram", x: "effect", group: "change", arrangement: "overlaid" },
        { type: "box", ...VALUES },
        { type: "bar", ...VALUES },
    ] as const;
    it.each(charts.flatMap((chart) => WORDS.map((word, first) => [chart, word, first] as const)))(
        "scenario: The change on each chart, %j from the value %s",
        (chart, _word, first) => {
            const { colors, option } = chartOf(chart, genes(first));

            expect<unknown[]>([...colors]).toEqual(IN_ORDER);
            expect(namesOf(option)).toEqual(WORDS);
        },
    );

    it.each(WORDS.map((word, first) => [word, first] as const))("scenario: The change on a map, from the value %s", (_word, first) => {
        const map = { type: "embedding", ...POINTS } as const;
        const withGap = genes(first).map(({ change, ...row }, index): ChartRow => (index === 0 ? row : { ...row, change: change ?? "" }));

        // In each slice the first group of the slice below goes one place up.
        const inFile = [0, 1, 2].map((place) => WORDS[(first + place) % 3]);
        const turns = [...inFile, inFile[2], inFile[0], inFile[1]];
        expect(
            seriesOf(chartOf(map, genes(first)).option)
                .slice(0, 6)
                .map(({ name }) => name),
        ).toEqual(turns);
        expect(chartOf(map, genes(first)).colors).toEqual(new Map(IN_ORDER));
        expect(chartOf(map, withGap).colors).toEqual(new Map(IN_ORDER));
        expect(chartOf(map, genes(first), WITHOUT_UP).colors).toEqual(new Map(IN_ORDER.slice(1)));
    });

    it("have the same colors in a report", () => {
        const rows = genes(2);
        const pairs = ["A", "B"].flatMap((arm) => ["Not changed", "Down", "Up"].map((change, index) => ({ arm, change, effect: index + 1 })));

        const boxes = seriesOf(reportOf({ chartType: "box", encoding: VALUES }, rows)).filter(({ type }) => type === "boxplot");
        expect(boxes.map((entry) => [entry.name, optionAt(entry, "itemStyle").borderColor])).toEqual(IN_ORDER);
        for (const type of ["bar", "stacked-bar", "normalized-bar"])
            expect(colorsOf(seriesOf(reportOf({ chartType: type, encoding: VALUES }, pairs)))).toEqual(IN_ORDER);
        for (const type of ["scatter", "histogram"]) {
            const encoding = type === "scatter" ? POINTS : { x: "effect", group: "change" };
            expect(colorsOf(seriesOf(reportOf({ chartType: type, encoding }, rows)))).toEqual(IN_ORDER);
        }
        const [radar] = seriesOf(reportOf({ chartType: "radar", encoding: VALUES }, pairs));
        expect(colorsOf(optionArray(radar ?? {}, "data"))).toEqual(IN_ORDER);
        const violin = seriesOf(reportOf({ chartType: "violin", encoding: VALUES }, rows)).filter(({ itemStyle }) => itemStyle !== undefined);
        expect(violin.map((entry) => [entry.name, optionAt(entry, "itemStyle").color])).toEqual([...IN_ORDER, ...IN_ORDER]);
    });

    it("have the same colors on a scatter with shapes", () => {
        const option = reportOf({ chartType: "scatter", encoding: { ...POINTS, shape: "arm" } }, genes(2));

        const points = seriesOf(option).filter(({ data }) => Array.isArray(data) && data.length > 0);
        expect(colorsOf(points)).toEqual(IN_ORDER);
    });

    it("have the same colors on the lines and the bands of a composition", () => {
        const rows = [1, 2].flatMap((x) => ["Not changed", "Down", "Up"].map((change) => ({ x, y: x, low: x - 1, high: x + 1, change })));
        const line = { form: "line", encoding: { x: "x", y: "y", group: "change" } };
        const band = { form: "area", encoding: { x: "x", y: "high", y0: "low", group: "change" } };

        const option = reportOf({ composition: { series: [line, band] } }, rows);

        const lines = seriesOf(option).map((entry) => [entry.name, optionAt(entry, "itemStyle").color]);
        expect(lines).toEqual([...IN_ORDER, ...IN_ORDER.flatMap((group) => [group, group])]);
    });

    it("scenario: A filter hides a value", () => {
        const onlyUnchanged: TableInput["filters"] = [{ kind: "set", column: "change", values: ["Not changed"] }];
        const mixed = genes(0, ["Up", "Down", "Mixed"]);
        const withoutMixed: TableInput["filters"] = [{ kind: "set", column: "change", values: ["Mixed"], exclude: true }];

        for (const chart of [...charts, { type: "embedding", ...POINTS } as const]) {
            expect<unknown[]>([...chartOf(chart, genes(2), onlyUnchanged).colors]).toEqual(IN_ORDER.slice(2));
            expect<unknown[]>([...chartOf(chart, mixed, withoutMixed).colors]).toEqual([
                ["Up", CHART_PALETTE[0]],
                ["Down", CHART_PALETTE[1]],
            ]);
        }
    });

    it.each(["NS", "not significant"])("give %s the color of no change, after the two directions", (word) => {
        for (const chart of charts) {
            expect<unknown[]>([...chartOf(chart, genes(0, [word, "Down", "Up"])).colors]).toEqual([
                ["Up", CHANGE_COLORS.up],
                ["Down", CHANGE_COLORS.down],
                [word, CHANGE_COLORS.none],
            ]);
        }
    });

    it("scenario: A gene with no value in a change column", () => {
        const rows = genes(1).map(({ change, ...row }, index): ChartRow => (index % 10 === 0 ? row : { ...row, change: change ?? "" }));

        for (const chart of charts) {
            const { rows: places, option } = chartOf(chart, rows);
            // The samples, the outliers, and the whiskers of a group come after its mark.
            const marks = seriesOf(option).filter(({ type, xAxisIndex }, index) => places[index] !== undefined && type !== "custom" && xAxisIndex !== 1);
            const paint = chart.type === "box" ? "borderColor" : "color";
            const drawn = [...new Map(marks.map((entry) => [entry.name, optionAt(entry, "itemStyle")[paint]] as const))];
            // A scatter with names draws no row with no group.
            expect<unknown[]>(drawn).toEqual("label" in chart ? IN_ORDER : [...IN_ORDER, [undefined, MUTED_CHART_COLOR]]);
        }
    });

    it.each(["bar", "stacked-bar", "normalized-bar", "radar", "violin", "box"])("stand before the rows with no value on a %s of a report", (chartType) => {
        const pairs = ["A", "B"].flatMap((arm): ChartRow[] => [
            { arm, effect: 1 },
            ...["Not changed", "Down", "Up"].map((change, index) => ({ arm, change, effect: index + 2 })),
        ]);

        const series = seriesOf(reportOf({ chartType, encoding: VALUES }, pairs));

        const entries = chartType === "radar" ? optionArray(series[0] ?? {}, "data") : series.filter(({ type }) => type !== "scatter");
        const paint = chartType === "box" ? "borderColor" : "color";
        const drawn = entries.flatMap(({ name, itemStyle }) => (itemStyle === undefined ? [] : [[name, optionOf(itemStyle)[paint]] as const]));
        expect<unknown[]>(drawn.slice(0, 3)).toEqual(IN_ORDER);
        expect(drawn.slice(3).map(([, color]) => color)).toEqual([MUTED_CHART_COLOR]);
    });

    it("scenario: Two group columns in one composition", () => {
        const table = tableOf(genes(0));
        const encoding = { x: "effect", y: "p" };
        const series = ["change", "arm"].map((group) => ({ form: "scatter" as const, encoding: { ...encoding, group } }));
        const binding = { kind: "artifact-table", path: "a.csv", hash: "none:0" } as const;
        const valuesOf = (column: string): string[] => (column === "arm" ? ["A", "B"] : WORDS);
        const file = { places: [...genes(0).keys()], groups: valuesOf };

        const drawn = deriveChart({ kind: "chart", id: "figure", binding, composition: { series } }, chartRows(table, file.places), undefined, { file });

        const entries = seriesOf(drawn._unsafeUnwrap().option);
        expect(colorsOf(entries.slice(0, 3))).toEqual(IN_ORDER);
        expect(entries.slice(3).map(({ name, itemStyle }) => [name, itemStyle])).toEqual([
            ["A", undefined],
            ["B", undefined],
        ]);
    });

    it("scenario: A focus on one value", () => {
        const pairs = ["Down", "Up", "Not changed"].map((change) => ({ arm: "A", change, effect: 1 }));

        expect(colorsOf(seriesOf(reportOf({ chartType: "bar", encoding: VALUES, focus: ["Down"] }, pairs)))).toEqual([
            ["Up", MUTED_CHART_COLOR],
            ["Down", FOCUS_CHART_COLOR],
            ["Not changed", MUTED_CHART_COLOR],
        ]);
    });

    it("scenario: Another column with a null category", () => {
        const rows = genes(0, ["not_significant", "significant"]);

        for (const chart of charts) {
            const { colors } = chartOf(chart, rows);
            expect<unknown[]>([...colors]).toEqual([
                ["not_significant", MUTED_CHART_COLOR],
                ["significant", CHART_PALETTE[0]],
            ]);
        }
    });
});

/** Different spellings of one word, each one with one more space. */
const spellings = (count: number): string[] => Array.from({ length: count }, (_, place) => "up".padEnd(2 + place, " "));

describe("the rule of a change column", () => {
    it("scenario: A column with many spellings", () => {
        expect(new Set(spellings(25)).size).toBe(25);
        expect(isChangeColumn([...spellings(24), ...spellings(24), undefined, "NA"])).toBe(true);
        expect(isChangeColumn(spellings(25))).toBe(false);
    });

    it("scenario: A long name", () => {
        expect(isChangeColumn(["up".padEnd(40, " "), "down"])).toBe(true);
        expect(isChangeColumn(["up".padEnd(41, " "), "down"])).toBe(false);
    });

    it.each([
        [["Up", "Down", "Not changed"], true],
        [["UPREGULATED", "down-regulated", "no change", "Unchanged"], true],
        [["not_significant", "up"], true],
        [["Not Sig", "ns", "down"], true],
        [["up", undefined, "NA", ""], true],
        [["up"], true],
        [["down"], true],
        [[" up ", "Not  Changed"], true],
        [["Up", "Down", "n.s."], false],
        [["ns", "not changed"], false],
        [["Up", "Down", "Mixed"], false],
        [["up in arm A", "ns"], false],
        [[1, 2], false],
        [[undefined, "NA", ""], false],
        [["up", " "], false],
        [[], false],
    ])("%j gives %j", (values, isChange) => {
        expect(isChangeColumn(values)).toBe(isChange);
    });

    it("names the change of one value, and puts the groups in one order", () => {
        expect(["Up-Regulated", "DOWN", "no_change", "n.s.", undefined, null, 1].map(changeOf)).toEqual([
            "up",
            "down",
            "none",
            undefined,
            undefined,
            undefined,
            undefined,
        ]);
        const groups = ["ns", undefined, "Down", "up", "Unchanged", "Upregulated"];
        expect(inChangeOrder(groups, (name) => name)).toStrictEqual(["up", "Upregulated", "Down", "ns", "Unchanged", undefined]);
    });
});
