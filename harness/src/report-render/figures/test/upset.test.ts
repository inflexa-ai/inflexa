/**
 * The UpSet figure: the computed set sizes and exact intersections, their order, the three aligned grids, the
 * cap on the drawn intersections, and each refusal. The rows follow the membership table of TCGA LAML in the
 * gallery: one row for each sample and each mutated gene.
 */

import { describe, expect, it } from "bun:test";

import type { ChartBlock } from "../../../contracts/report-blocks.js";
import { FileViewSchema, UPSET_SET_LIMIT } from "../../../contracts/view.js";
import { deriveChartOption, type ChartRow, type EchartOption } from "../../chart.js";
import { CHART_EXPORT_SIZES, CHART_INK } from "../../design.js";
import { UPSET_INTERSECTION_LIMIT, upsetSummary } from "../upset.js";
import { deriveView } from "../../derive-view.js";
import { ViewFactsSchema } from "../../view-facts.js";
import { viewTable } from "../../view-rows.js";
import { optionArray, optionAt, optionList, optionNumber, optionNumbers, optionOf, optionStrings, seriesOf } from "../../test/options.js";

type Encoding = NonNullable<ChartBlock["encoding"]>;

const HASH = `sha256:${"a".repeat(64)}`;

const ENCODING: Encoding = { x: "sample", group: "gene" };

function upset(encoding: Encoding = ENCODING): ChartBlock {
    return { kind: "chart", id: "sets", binding: { kind: "artifact-table", path: "upset_membership.csv", hash: HASH }, chartType: "upset", encoding };
}

/** The membership of one sample: one row for each gene. */
function member(sample: string, ...genes: string[]): ChartRow[] {
    return genes.map((gene) => ({ sample, gene }));
}

/**
 * Nine samples over four genes. DNMT3A holds five samples, FLT3 and NPM1 hold four each, and IDH2 holds one.
 * The IDH2 row comes first, thus the first appearance and the size order differ.
 */
const ROWS: ChartRow[] = [
    ...member("TCGA-AB-2808", "IDH2"),
    ...member("TCGA-AB-2802", "FLT3", "NPM1", "DNMT3A"),
    ...member("TCGA-AB-2803", "FLT3", "NPM1"),
    ...member("TCGA-AB-2804", "NPM1", "FLT3"),
    ...member("TCGA-AB-2805", "NPM1", "DNMT3A"),
    ...member("TCGA-AB-2806", "FLT3"),
    ...member("TCGA-AB-2807", "DNMT3A"),
    ...member("TCGA-AB-2809", "DNMT3A"),
    ...member("TCGA-AB-2810", "DNMT3A"),
];

function derive(rows: readonly ChartRow[] = ROWS, encoding: Encoding = ENCODING): EchartOption {
    return deriveChartOption(upset(encoding), rows)._unsafeUnwrap();
}

function refusal(rows: readonly ChartRow[], encoding: Encoding = ENCODING): string {
    return deriveChartOption(upset(encoding), rows)._unsafeUnwrapErr().detail;
}

function seriesById(option: EchartOption, id: string): EchartOption {
    const found = seriesOf(option).find((entry) => entry.id === id);
    if (found === undefined) throw new Error(`no series ${id}`);
    return found;
}

function axesOf(option: EchartOption, key: "xAxis" | "yAxis"): EchartOption[] {
    return optionArray(option, key);
}

function axisAt(option: EchartOption, key: "xAxis" | "yAxis", index: number): EchartOption {
    const axis = axesOf(option, key)[index];
    if (axis === undefined) throw new Error(`the option holds no ${key} ${index}`);
    return axis;
}

/** One element in each of `count` distinct combinations of six sets, largest combinations first. */
function manyIntersections(count: number): ChartRow[] {
    const sets = ["A", "B", "C", "D", "E", "F"];
    const rows: ChartRow[] = [];
    for (let mask = 1; mask <= count; mask += 1) {
        for (const [place, set] of sets.entries()) {
            if ((mask & (1 << place)) !== 0) rows.push({ sample: `e${mask}`, gene: set });
        }
    }
    return rows;
}

describe("the upset summary", () => {
    it("computes the size of each set, largest first, and the exact intersection of each element", () => {
        const summary = upsetSummary(ROWS, "sample", "gene")._unsafeUnwrap();
        expect(summary.sets).toEqual([
            { name: "DNMT3A", size: 5 },
            { name: "FLT3", size: 4 },
            { name: "NPM1", size: 4 },
            { name: "IDH2", size: 1 },
        ]);
        // Each element counts in one intersection alone: the exact combination of its sets.
        expect(summary.intersections.map((entry) => [entry.members.map((place) => summary.sets[place]?.name), entry.size])).toEqual([
            [["DNMT3A"], 3],
            [["FLT3", "NPM1"], 2],
            [["FLT3"], 1],
            [["IDH2"], 1],
            [["DNMT3A", "NPM1"], 1],
            [["DNMT3A", "FLT3", "NPM1"], 1],
        ]);
        expect(summary.intersections.reduce((sum, entry) => sum + entry.size, 0)).toBe(9);
    });

    it("ignores a row with an empty set cell, because its element is in no set", () => {
        const summary = upsetSummary([...ROWS, { sample: "TCGA-AB-2811", gene: "" }], "sample", "gene")._unsafeUnwrap();
        expect(summary.intersections.reduce((sum, entry) => sum + entry.size, 0)).toBe(9);
    });
});

/**
 * The exact intersections of the TCGA LAML membership table of the gallery: 115 samples over the six most
 * mutated genes, as the count of samples of each combination. The rows expand each count into its samples.
 */
const LAML_INTERSECTIONS: ReadonlyArray<readonly [number, readonly string[]]> = [
    [22, ["FLT3"]],
    [13, ["IDH2"]],
    [9, ["DNMT3A"]],
    [9, ["TET2"]],
    [8, ["FLT3", "NPM1"]],
    [7, ["DNMT3A", "FLT3"]],
    [7, ["DNMT3A", "NPM1"]],
    [6, ["DNMT3A", "FLT3", "NPM1"]],
    [6, ["DNMT3A", "IDH1"]],
    [4, ["DNMT3A", "IDH2"]],
    [4, ["NPM1"]],
    [4, ["IDH1", "NPM1"]],
    [2, ["DNMT3A", "TET2"]],
    [2, ["IDH1"]],
    [1, ["DNMT3A", "FLT3", "TET2"]],
    [1, ["FLT3", "IDH2"]],
    [1, ["FLT3", "NPM1", "TET2"]],
    [1, ["FLT3", "IDH1"]],
    [1, ["DNMT3A", "FLT3", "IDH1", "TET2"]],
    [1, ["DNMT3A", "FLT3", "IDH2"]],
    [1, ["DNMT3A", "FLT3", "IDH1", "NPM1"]],
    [1, ["DNMT3A", "FLT3", "NPM1", "TET2"]],
    [1, ["FLT3", "TET2"]],
    [1, ["DNMT3A", "IDH1", "NPM1"]],
    [1, ["DNMT3A", "IDH1", "TET2"]],
    [1, ["IDH1", "IDH2"]],
];

const LAML_ROWS: ChartRow[] = LAML_INTERSECTIONS.flatMap(([count, genes], place) =>
    Array.from({ length: count }, (_entry, index) => member(`TCGA-${place}-${index}`, ...genes)).flat(),
);

describe("the upset figure on the LAML membership table", () => {
    it("computes the six set sizes and the 26 exact intersections, and draws each one", () => {
        const summary = upsetSummary(LAML_ROWS, "sample", "gene")._unsafeUnwrap();
        expect(summary.sets).toEqual([
            { name: "FLT3", size: 52 },
            { name: "DNMT3A", size: 48 },
            { name: "NPM1", size: 33 },
            { name: "IDH2", size: 20 },
            { name: "IDH1", size: 18 },
            { name: "TET2", size: 17 },
        ]);
        expect(summary.intersections).toHaveLength(26);
        expect(summary.intersections.reduce((sum, entry) => sum + entry.size, 0)).toBe(115);
        const option = derive(LAML_ROWS);
        const bars = seriesById(option, "intersections");
        expect(optionNumbers(bars.data).slice(0, 5)).toEqual([22, 13, 9, 9, 8]);
        expect(optionStrings(axisAt(option, "xAxis", optionNumber(bars.xAxisIndex)).data).slice(0, 5)).toEqual([
            "FLT3",
            "IDH2",
            "DNMT3A",
            "TET2",
            "FLT3 & NPM1",
        ]);
        expect(axisAt(option, "xAxis", optionNumber(seriesById(option, "members").xAxisIndex)).name).toBeUndefined();
    });
});

describe("the upset figure", () => {
    it("draws the intersection sizes as bars on top, in the sorted order, with their counts", () => {
        const option = derive();
        const bars = seriesById(option, "intersections");
        expect(bars.type).toBe("bar");
        expect(bars.data).toEqual([3, 2, 1, 1, 1, 1]);
        expect(bars.label).toEqual(expect.objectContaining({ show: true, position: "top" }));
        expect(bars.itemStyle).toEqual({ color: CHART_INK });
        const top = axisAt(option, "xAxis", optionNumber(bars.xAxisIndex));
        expect(top.data).toEqual(["DNMT3A", "FLT3 & NPM1", "FLT3", "IDH2", "DNMT3A & NPM1", "DNMT3A & FLT3 & NPM1"]);
        expect(axisAt(option, "yAxis", optionNumber(bars.yAxisIndex)).name).toBe("Intersection size");
    });

    it("draws the dot matrix: a dark dot for each member set, a light dot for each other set, and a line that joins the member dots", () => {
        const option = derive();
        const members = seriesById(option, "members");
        const absent = seriesById(option, "absent");
        const joins = seriesById(option, "joins");
        // The set axis reads the largest set at the top.
        const matrixY = axisAt(option, "yAxis", optionNumber(members.yAxisIndex));
        expect(matrixY).toMatchObject({ type: "category", inverse: true, data: ["DNMT3A", "FLT3", "NPM1", "IDH2"] });
        expect(members.data).toEqual([
            [0, 0],
            [1, 1],
            [1, 2],
            [2, 1],
            [3, 3],
            [4, 0],
            [4, 2],
            [5, 0],
            [5, 1],
            [5, 2],
        ]);
        expect(members.itemStyle).toEqual(expect.objectContaining({ color: CHART_INK }));
        expect(optionList(absent.data).length).toBe(6 * 4 - 10);
        expect(optionAt(absent, "itemStyle").color).not.toBe(CHART_INK);
        // A line joins the top and the bottom member dot of each intersection of two sets or more.
        expect(joins.type).toBe("lines");
        expect(joins.data).toEqual([
            {
                coords: [
                    [1, 1],
                    [1, 2],
                ],
            },
            {
                coords: [
                    [4, 0],
                    [4, 2],
                ],
            },
            {
                coords: [
                    [5, 0],
                    [5, 2],
                ],
            },
        ]);
        // The matrix and the bars share the intersection axis.
        expect(axisAt(option, "xAxis", optionNumber(members.xAxisIndex)).data).toEqual(
            axisAt(option, "xAxis", optionNumber(seriesById(option, "intersections").xAxisIndex)).data,
        );
    });

    it("draws the set sizes as bars at the left, on the set axis of the matrix, growing to the left", () => {
        const option = derive();
        const sets = seriesById(option, "sets");
        expect(sets.data).toEqual([5, 4, 4, 1]);
        const valueX = axisAt(option, "xAxis", optionNumber(sets.xAxisIndex));
        expect(valueX).toMatchObject({ type: "value", inverse: true, name: "Set size" });
        const setY = axisAt(option, "yAxis", optionNumber(sets.yAxisIndex));
        expect(setY).toMatchObject({ type: "category", inverse: true, data: ["DNMT3A", "FLT3", "NPM1", "IDH2"], show: false });
        // The three grids line up: the set bars share the rows of the matrix, and the top bars share its columns.
        const grids = optionArray(option, "grid");
        const matrix = grids[optionNumber(seriesById(option, "members").xAxisIndex)];
        const left = grids[optionNumber(sets.xAxisIndex)];
        const top = grids[optionNumber(seriesById(option, "intersections").xAxisIndex)];
        if (matrix === undefined || left === undefined || top === undefined) throw new Error("the option holds fewer than three grids");
        expect(left.top).toBe(matrix.top);
        expect(left.bottom).toBe(matrix.bottom);
        expect(top.left).toBe(matrix.left);
        expect(top.right).toBe(matrix.right);
    });

    it("draws the largest intersections alone past the cap, and the axis title states the hidden count", () => {
        const option = derive(manyIntersections(40));
        const bars = seriesById(option, "intersections");
        expect(optionList(bars.data)).toHaveLength(UPSET_INTERSECTION_LIMIT);
        const matrixX = axisAt(option, "xAxis", optionNumber(seriesById(option, "members").xAxisIndex));
        expect(matrixX.name).toBe(`Intersections: ${UPSET_INTERSECTION_LIMIT} of 40 shown`);
        expect(axisAt(option, "xAxis", optionNumber(bars.xAxisIndex)).name).toBeUndefined();
    });

    it("states no intersection title where each intersection draws", () => {
        const option = derive();
        expect(axisAt(option, "xAxis", optionNumber(seriesById(option, "members").xAxisIndex)).name).toBeUndefined();
    });

    it("sizes the dots for each export through one media rule for each export size", () => {
        const option = derive(manyIntersections(40));
        const media = optionArray(option, "media");
        const single = media.find((rule) => optionAt(rule, "query").maxWidth === CHART_EXPORT_SIZES.single.widthPx);
        expect(single).toBeDefined();
        const singleOption = optionAt(optionOf(single), "option");
        const series = seriesOf(singleOption);
        const place = seriesOf(option).findIndex((entry) => entry.id === "members");
        const pageDot = optionNumber(seriesById(option, "members").symbolSize);
        const drawn = series[place];
        if (drawn === undefined) throw new Error("the media option holds no members series");
        expect(optionNumber(drawn.symbolSize)).toBeLessThan(pageDot);
        expect(optionNumber(drawn.symbolSize)).toBeGreaterThan(1);
    });

    it("gives the same option for the same rows", () => {
        expect(JSON.stringify(derive())).toBe(JSON.stringify(derive()));
    });
});

describe("the upset refusals", () => {
    it("refuses a table with no rows", () => {
        expect(refusal([])).toBe("The upset figure has no rows. It needs one row for each member of each set.");
    });

    it("refuses a membership that two rows state", () => {
        expect(refusal([...ROWS, { sample: "TCGA-AB-2806", gene: "FLT3" }])).toBe(
            'The element "TCGA-AB-2806" is a member of the set "FLT3" in two rows. The table holds one row for each member of each set.',
        );
    });

    it("refuses more sets than the bound", () => {
        const rows = Array.from({ length: UPSET_SET_LIMIT + 1 }, (_entry, place) => ({ sample: `e${place}`, gene: `G${place}` }));
        expect(refusal(rows)).toBe(
            `The table names ${UPSET_SET_LIMIT + 1} sets. An upset figure draws ${UPSET_SET_LIMIT} sets at most, thus a table of fewer sets serves the reader.`,
        );
    });

    it("refuses a row that names no element", () => {
        expect(refusal([...ROWS, { sample: "", gene: "FLT3" }])).toBe('A row of the set "FLT3" names no element in the "sample" column.');
    });

    it("refuses a table whose rows name no set", () => {
        expect(refusal([{ sample: "e1", gene: "" }])).toBe('The table names no set in the "gene" column, thus the figure has no intersection to draw.');
    });

    it("refuses a block with no set channel", () => {
        expect(refusal(ROWS, { x: "sample" })).toBe('The upset figure needs a column for the "group" channel.');
    });

    it("refuses a transform or an order on a channel", () => {
        expect(refusal(ROWS, { x: { column: "sample", transform: "rank" }, group: "gene" })).toBe(
            'The upset figure reads the "x" channel as a plain column, thus it takes no transform and no order.',
        );
    });

    it("refuses a channel that it does not read", () => {
        expect(refusal(ROWS, { x: "sample", group: "gene", y: "gene" })).toBe('The upset chart takes no "y" channel.');
    });
});

describe("the upset chart of a view", () => {
    const viewOf = (rows: readonly ChartRow[]) => {
        const view = FileViewSchema.parse({ kind: "table", source: { path: "/a/sets.csv" }, chart: { type: "upset", x: "sample", group: "gene" } });
        if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
        return deriveView({ ...view, chart: view.chart }, { table: viewTable(["sample", "gene"], rows, false), trees: {} })._unsafeUnwrap();
    };

    // An app finds the sets and the intersections under these names, for the hover and for the selection.
    it("scenario: The names that an app reads from the option", () => {
        const { option } = viewOf(ROWS);

        expect(seriesOf(option).map(({ id }) => id)).toEqual(["intersections", "sets", "absent", "joins", "members"]);
        expect(axisAt(option, "yAxis", 1).data).toEqual(["DNMT3A", "FLT3", "NPM1", "IDH2"]);
        expect(seriesById(option, "intersections").data).toEqual([3, 2, 1, 1, 1, 1]);
        // Each dot is the place of its intersection, and then the place of its set.
        expect(seriesById(option, "members").data).toEqual([
            [0, 0],
            [1, 1],
            [1, 2],
            [2, 1],
            [3, 3],
            [4, 0],
            [4, 2],
            [5, 0],
            [5, 1],
            [5, 2],
        ]);
    });

    it("scenario: The agent reads how many elements are in more than one set", () => {
        const { facts } = viewOf(ROWS);

        expect(facts.groups).toContainEqual({ name: "DNMT3A", rows: 5 });
        expect(ViewFactsSchema.parse(facts).overlap).toEqual({
            elements: 9,
            shared: 4,
            intersections: 6,
            largestShared: [
                { sets: ["FLT3", "NPM1"], elements: 2 },
                { sets: ["DNMT3A", "NPM1"], elements: 1 },
                { sets: ["DNMT3A", "FLT3", "NPM1"], elements: 1 },
            ],
        });
    });

    it("scenario: Sets that share nothing", () => {
        expect(viewOf([...member("s1", "FLT3"), ...member("s2", "NPM1")]).facts.overlap).toEqual({
            elements: 2,
            shared: 0,
            intersections: 2,
            largestShared: [],
        });
    });
});
