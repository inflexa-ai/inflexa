/**
 * The volcano figure: the null points under the two signal sides, the counts in the legend, the labels of the
 * most significant signal points, and the symmetric effect axis.
 */

import { textOf } from "../../../lib/unknown-text.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { describe, expect, it } from "bun:test";

import type { ChartBlock } from "../../../contracts/report-blocks.js";
import { VOLCANO_EFFECT_THRESHOLD, VOLCANO_P_THRESHOLD } from "../../chart-presets.js";
import { deriveChartOption, GUIDE_CARRIER_ID, type ChartOpts, type ChartRow, type EchartOption } from "../../chart.js";
import { exportOption } from "../../chart-renderers.js";
import { CHART_PALETTE, MUTED_CHART_COLOR } from "../../design.js";
import { BELOW_RESOLUTION_SYMBOL, DENSE_NULL_SYMBOL_PX, DENSE_NULL_Z, DENSE_SIGNAL_SYMBOL_PX, niceCeiling, POINT_NAMES } from "../dense.js";
import { leaderNameBox, overlaps, PAGE_PLOT_FRAME, type LeaderName } from "../label-room.js";
import { sizeRenders } from "./__fixtures__/size-renders.js";
import { FIGURE_MODULES } from "../index.js";
import { VOLCANO_FIGURE, VOLCANO_LABEL_COUNT } from "../volcano.js";
import {
    markLineData,
    optionArray,
    optionAt,
    optionList,
    optionNumber,
    optionNumbers,
    optionOf,
    optionPair,
    optionPairRows,
    optionsOf,
    seriesOf,
} from "../../test/options.js";

type Encoding = NonNullable<ChartBlock["encoding"]>;

const LABEL_SIDES = ["right", "left", "top"] as const satisfies readonly LeaderName["side"][];

/** The label side that one placed name carries, or a failed test. */
function labelSide(label: EchartOption): LeaderName["side"] {
    const side = LABEL_SIDES.find((candidate) => candidate === label.position);
    if (side === undefined) throw new Error(`a name label carries the position ${textOf(label.position)}`);
    return side;
}

const HASH = `sha256:${"a".repeat(64)}`;
const OPTS: ChartOpts = { figures: { volcano: VOLCANO_FIGURE } };
const ENCODING: Encoding = { x: "log2FoldChange", y: "padj", label: "gene_symbol" };

function block(encoding: Encoding = ENCODING, extra: Partial<ChartBlock> = {}): ChartBlock {
    return {
        kind: "chart",
        id: "v1",
        binding: { kind: "artifact-table", path: "bulk_rnaseq/de_results.csv", hash: HASH },
        chartType: "volcano",
        encoding,
        ...extra,
    };
}

/**
 * An excerpt of the pasilla table of DESeq2: twelve signal genes, one signal gene with no symbol, a gene past
 * the effect cut with no significant p, null genes, and a gene with no adjusted p.
 */
const ROWS: ChartRow[] = [
    { gene_symbol: "Kal1", log2FoldChange: -4.619, padj: 1.7e-159 },
    { gene_symbol: "Ant2", log2FoldChange: 2.9, padj: 8.17e-110 },
    { gene_symbol: "", log2FoldChange: 3.3, padj: 1e-108 },
    { gene_symbol: "Hml", log2FoldChange: -2.197, padj: 3.45e-106 },
    { gene_symbol: "sesB", log2FoldChange: -3.18, padj: 1.03e-103 },
    { gene_symbol: "CG3770", log2FoldChange: -2.56, padj: 1.77e-73 },
    { gene_symbol: "Oadh", log2FoldChange: -4.162, padj: 1.06e-68 },
    { gene_symbol: "gas", log2FoldChange: -3.511, padj: 2.67e-57 },
    { gene_symbol: "sv2", log2FoldChange: -2.445, padj: 6.62e-55 },
    { gene_symbol: "Ama", log2FoldChange: 2.68, padj: 7.04e-46 },
    { gene_symbol: "LpR2", log2FoldChange: 2.328, padj: 4.62e-37 },
    { gene_symbol: "Rgk1", log2FoldChange: -3.642, padj: 1.26e-36 },
    { gene_symbol: "Ugt317A1", log2FoldChange: -1.575, padj: 3.13e-35 },
    { gene_symbol: "l(1)G0196", log2FoldChange: 0.9, padj: 4.17e-33 },
    { gene_symbol: "Sirup", log2FoldChange: 5.934, padj: 0.4 },
    { gene_symbol: "a", log2FoldChange: 0.0023, padj: 0.997 },
    { gene_symbol: "abd-A", log2FoldChange: -0.491, padj: "" },
    { gene_symbol: "bgm", log2FoldChange: 0.21, padj: 0.61 },
];

function derive(chartBlock: ChartBlock = block(), rows: readonly ChartRow[] = ROWS): EchartOption {
    return deriveChartOption(chartBlock, rows, undefined, {}, OPTS)._unsafeUnwrap();
}

function firstOf<T>(items: readonly T[], label: string): T {
    const [first] = items;
    if (first === undefined) throw new Error(`no ${label}`);
    return first;
}

/** The item style of one side, with its members narrowed. */
function styleOf(series: EchartOption): Record<string, unknown> {
    const style = parseUnknownRecord(series.itemStyle);
    if (style === undefined) throw new Error("the series holds no item style");
    return style;
}

/** The names of the points of one series that carry a shown label. */
function labeled(series: EchartOption): string[] {
    return optionList(series.data)
        .flatMap((item) => {
            const record = parseUnknownRecord(item);
            return record !== undefined && "label" in record ? [record] : [];
        })
        .map((item) => textOf(item.name));
}

describe("the volcano figure", () => {
    it("registers in the figure registry", () => {
        expect(FIGURE_MODULES.volcano).toBe(VOLCANO_FIGURE);
    });

    it("draws the null points under the two signal sides, gray and smaller", () => {
        const [down, up, ns] = seriesOf(derive());
        if (down === undefined || up === undefined || ns === undefined) throw new Error("the option holds fewer than three sides");
        const downStyle = styleOf(down);
        expect(downStyle.color).toBe(CHART_PALETTE[0]);
        expect(downStyle.opacity).toBeTypeOf("number");
        const upStyle = styleOf(up);
        expect(upStyle.color).toBe(CHART_PALETTE[1]);
        expect(upStyle.opacity).toBeTypeOf("number");
        const nsStyle = styleOf(ns);
        expect(nsStyle.color).toBe(MUTED_CHART_COLOR);
        expect(nsStyle.opacity).toBeTypeOf("number");
        expect(ns.z).toBe(DENSE_NULL_Z);
        // The runtime draws a scatter at the order 2 where the series names none, thus the null layer sits under.
        expect(down.z === undefined || optionNumber(down.z) > DENSE_NULL_Z).toBe(true);
        expect(ns.symbolSize).toBe(DENSE_NULL_SYMBOL_PX);
        expect(up.symbolSize).toBe(DENSE_SIGNAL_SYMBOL_PX);
        expect(optionNumber(ns.symbolSize)).toBeLessThan(optionNumber(up.symbolSize));
    });

    it("names each side in the legend with the count of its points", () => {
        const names = seriesOf(derive())
            .slice(0, 3)
            .map((series) => series.name);
        // The gene with no adjusted p draws no point, thus it counts on no side.
        expect(names).toEqual(["Down (9)", "Up (4)", "Below a threshold (4)"]);
        expect(optionAt(derive(), "legend").data).toEqual([
            { name: "Down (9)", icon: "circle" },
            { name: "Up (4)", icon: "circle" },
            { name: "Below a threshold (4)", icon: "circle" },
        ]);
    });

    it("names the eight most significant signal points that carry a name, in the order of their p", () => {
        const series = seriesOf(derive());
        const names = optionOf(series.at(-1));
        expect(names.name).toBe(POINT_NAMES);
        // The page frame reads a window 1280 pixels wide, thus the runtime hides a name that still overlaps another
        // on a narrower window.
        expect(names.labelLayout).toEqual({ hideOverlap: true });
        // `l(1)G0196` is significant under the effect cut, and the gene with no symbol names nothing, thus
        // neither takes a place. `Ama` is the ninth signal gene with a name.
        expect(optionArray(names, "data").map((item) => item.name)).toEqual(["Kal1", "Ant2", "Hml", "sesB", "CG3770", "Oadh", "gas", "sv2"]);
        expect(VOLCANO_LABEL_COUNT).toBe(8);
        // The points carry no label of the runtime, thus no name hides and no name draws two times.
        for (const points of series.slice(0, 3)) {
            expect(labeled(points)).toEqual([]);
            expect(points.labelLayout).toBeUndefined();
        }
    });

    it("places each name clear of each other name and of each point, with a leader line to its point", () => {
        const names = optionOf(seriesOf(derive()).at(-1));
        const items = optionArray(names, "data");
        const plot = { x: { min: -6, max: 6 }, y: { min: 0, max: 200 } };
        const boxes = items.map((item) => {
            const [x, y] = optionPair(item.value);
            const placed: LeaderName = { x, y, side: labelSide(optionAt(item, "label")) };
            return leaderNameBox(placed, textOf(item.name), plot, PAGE_PLOT_FRAME);
        });
        for (const [index, box] of boxes.entries()) {
            for (const other of boxes.slice(index + 1)) expect(overlaps(box, other)).toBe(false);
            for (const row of ROWS) {
                const p = Number(row.padj);
                if (row.padj === "" || !(p > 0)) continue;
                const [x, y] = [Number(row.log2FoldChange), -Math.log10(p)];
                expect(x > box.left && x < box.right && y > box.bottom && y < box.top).toBe(false);
            }
        }
        const leaders = optionPairRows(optionAt(names, "markLine").data);
        expect(leaders).toHaveLength(8);
        const [firstLeader] = leaders;
        if (firstLeader === undefined) throw new Error("the name series drew no leader line");
        expect(firstLeader[0].coord).toEqual([-4.619, -Math.log10(1.7e-159)]);
        expect(firstLeader[1].coord).toEqual(optionNumbers(firstOf(items, "named point").value));
    });

    it("draws the effect axis symmetric around zero, and the p axis from zero", () => {
        const option = derive();
        const x = optionAt(option, "xAxis");
        // The largest effect is 5.934, and the axis ends at the round number past it on both sides.
        expect(x.min).toBe(-6);
        expect(x.max).toBe(6);
        expect(optionAt(option, "yAxis").min).toBe(0);
    });

    it("keeps the guides and the split on one pair of cuts", () => {
        const option = derive(block(ENCODING, { thresholds: { significance: 1e-60, effect: 3 } }));
        const names = seriesOf(option)
            .slice(0, 3)
            .map((series) => series.name);
        // Under the tighter cuts `Kal1`, `sesB`, and `Oadh` stay down, the unnamed gene stays up, and `Ant2` falls to null.
        expect(names).toEqual(["Down (3)", "Up (1)", "Below a threshold (13)"]);
        const guides = seriesOf(option)
            .filter(({ id }) => id === GUIDE_CARRIER_ID)
            .flatMap((series) => markLineData(series));
        expect(guides.map((guide) => (Array.isArray(guide) ? undefined : (optionOf(guide).yAxis ?? optionOf(guide).xAxis)))).toEqual([
            -Math.log10(1e-60),
            -3,
            3,
        ]);
        const defaults = seriesOf(derive())
            .filter(({ id }) => id === GUIDE_CARRIER_ID)
            .flatMap((series) => markLineData(series));
        expect(defaults.map((guide) => (Array.isArray(guide) ? undefined : (optionOf(guide).yAxis ?? optionOf(guide).xAxis)))).toEqual([
            -Math.log10(VOLCANO_P_THRESHOLD),
            -VOLCANO_EFFECT_THRESHOLD,
            VOLCANO_EFFECT_THRESHOLD,
        ]);
    });

    it("prints the label of the p guide in the typographic form of the number helper", () => {
        const guideLabel = (option: EchartOption): EchartOption | undefined => {
            const found = seriesOf(option)
                .flatMap((series) => markLineData(series))
                .find((guide) => !Array.isArray(guide) && optionOf(guide).yAxis !== undefined);
            if (found === undefined) return undefined;
            return optionOf(optionOf(found).label);
        };
        expect(guideLabel(derive(block(ENCODING, { thresholds: { significance: 1e-7, effect: 1 } })))?.formatter).toBe("p 1e-7");
        expect(guideLabel(derive())?.formatter).toBe("p 0.05");
    });

    it("scenario: A volcano with a group column", () => {
        const rows = ROWS.map((row, index) => ({ ...row, process: index % 2 === 0 ? "Not significant" : "immune" }));
        const option = derive(block({ ...ENCODING, group: "process" }), rows);

        const [nulls, immune] = seriesOf(option);
        expect([nulls?.name, immune?.name]).toEqual(["Not significant", "immune"]);
        expect([styleOf(nulls ?? {}).color, styleOf(immune ?? {}).color]).toEqual([MUTED_CHART_COLOR, CHART_PALETTE[0]]);
        expect(optionNumber(nulls?.symbolSize)).toBeLessThan(optionNumber(immune?.symbolSize));
        expect(optionArray(optionAt(option, "legend"), "data").map(({ name }) => name)).toEqual(["Not significant", "immune"]);
        expect(seriesOf(option).at(-1)?.data).toEqual(seriesOf(derive()).at(-1)?.data);
    });

    const gene = (process: string, p: number | string, more: ChartRow = {}): ChartRow => ({
        gene_symbol: process,
        log2FoldChange: 2,
        padj: p,
        process,
        ...more,
    });
    const layersOf = (rows: readonly ChartRow[], column: string): unknown[] =>
        seriesOf(derive(block({ x: "log2FoldChange", y: "padj", group: column }), rows))
            .filter(({ id }) => id !== GUIDE_CARRIER_ID)
            .map(({ name, symbol, itemStyle }) => [name, symbol === BELOW_RESOLUTION_SYMBOL, parseUnknownRecord(itemStyle)?.color]);

    it("gives a layer to a group only when one of its rows draws", () => {
        expect(layersOf([gene("Ghost", ""), gene("Real", 0.001)], "process")).toEqual([["Real", false, CHART_PALETTE[0]]]);
        expect(layersOf([gene("Zero", 0)], "process")).toEqual([
            ["Zero", false, CHART_PALETTE[0]],
            ["Zero", true, CHART_PALETTE[0]],
        ]);
    });

    it("reads a missing group as a table of a view reads it", () => {
        expect(layersOf([gene("NA", 0.001), gene("Immune", 0.001), gene("", 0.001)], "process")).toEqual([
            [undefined, false, MUTED_CHART_COLOR],
            ["Immune", false, CHART_PALETTE[0]],
        ]);
        const rows = [gene("a", 0.001, { toString: "b" }), gene("c", 0.001)];
        expect(layersOf(rows, "toString")).toEqual([
            ["b", false, CHART_PALETTE[0]],
            [undefined, false, MUTED_CHART_COLOR],
        ]);
    });

    it("refuses more groups than its legend can name, also in a report", () => {
        const rows = (count: number): ChartRow[] => Array.from({ length: count }, (_, index) => gene(`P${String(index)}`, 0.5));
        const grouped = block({ x: "log2FoldChange", y: "padj", group: "process" });

        expect(deriveChartOption(grouped, rows(500), undefined, {}, OPTS).isOk()).toBe(true);
        expect(deriveChartOption(grouped, [...rows(500), gene("no p", "")], undefined, {}, OPTS).isOk()).toBe(true);
        expect(deriveChartOption(grouped, rows(501), undefined, {}, OPTS)._unsafeUnwrapErr().detail).toBe(
            'The group column "process" has 501 groups, and a volcano plot takes 500 at most.',
        );
    });

    it("draws a color of its own for each point with a number, and gray for the others", () => {
        const colored = block({ x: "log2FoldChange", y: "padj", color: "mean" });
        const option = derive(colored, [
            gene("a", 0.001, { mean: 5 }),
            gene("b", 0.01, { mean: "" }),
            gene("c", 0, { mean: 40 }),
            gene("d", "", { mean: 900 }),
        ]);

        const [scaled, nulls, zeros] = seriesOf(option);
        expect([scaled?.data, zeros?.data]).toEqual([[[2, 3, 5]], [[2, 3, 40]]]);
        expect([nulls?.data, styleOf(nulls ?? {}).color]).toEqual([[[2, 2]], MUTED_CHART_COLOR]);
        expect(optionArray(option, "visualMap")).toMatchObject([{ min: 5, max: 40, dimension: 2, seriesIndex: [0, 2] }]);
        const onlyZero = derive(colored, [gene("a", 0.001, { mean: "" }), gene("c", 0, { mean: 40 })]);
        expect(optionArray(onlyZero, "visualMap")).toMatchObject([{ min: 40, max: 40, seriesIndex: [0, 2] }]);
    });

    it("refuses a group beside a color, a transform of a color, and a column that no row holds", () => {
        const refusal = (encoding: Encoding): string => deriveChartOption(block(encoding), ROWS, undefined, {}, OPTS)._unsafeUnwrapErr().detail;

        expect(refusal({ ...ENCODING, group: "gene_symbol", color: "padj" })).toBe(
            'A "color" channel beside a "group" channel is a fault, because one chart colors by one channel.',
        );
        expect(refusal({ ...ENCODING, color: { column: "padj", transform: "log10" } })).toContain("it takes no transform and no order");
        expect(refusal({ ...ENCODING, group: "process" })).toBe('The column "process" is absent from every row.');
    });

    it("refuses a block with no p channel", () => {
        const problem = deriveChartOption(block({ x: "log2FoldChange" }), ROWS, undefined, {}, OPTS)._unsafeUnwrapErr();
        expect(problem.detail).toBe('The volcano chart needs a column for the "y" channel.');
    });

    it("draws a gene whose stored p is 0 at the top of the p axis as an upward triangle, counts it, and names it", () => {
        const rows: ChartRow[] = [...ROWS, { gene_symbol: "Zero1", log2FoldChange: -2.5, padj: 0 }, { gene_symbol: "Zero2", log2FoldChange: 0.3, padj: "0" }];
        const option = derive(block(), rows);
        const series = seriesOf(option);
        // A stored zero states a p under the resolution of the test, thus each one draws and counts on its side.
        expect(series.slice(0, 3).map((entry) => entry.name)).toEqual(["Down (10)", "Up (4)", "Below a threshold (5)"]);
        const triangles = series.filter((entry) => entry.symbol === BELOW_RESOLUTION_SYMBOL);
        expect(BELOW_RESOLUTION_SYMBOL).toBe("triangle");
        expect(triangles.map((entry) => entry.name)).toEqual(["Down (10)", "Below a threshold (5)"]);
        // The largest finite transformed p of the table is the top of the plotted range.
        const top = -Math.log10(1.7e-159);
        const [downTriangle, nullTriangle] = triangles;
        if (downTriangle === undefined || nullTriangle === undefined) throw new Error("the two zero-p rows drew no triangle pair");
        expect(downTriangle.data).toEqual([{ name: "Zero1", value: [-2.5, top] }]);
        expect(downTriangle.itemStyle).toEqual(series[0]?.itemStyle);
        expect(nullTriangle.data).toEqual([{ name: "Zero2", value: [0.3, top] }]);
        // The legend names the three sides alone.
        expect(optionArray(optionAt(option, "legend"), "data").map((entry) => entry.name)).toEqual(["Down (10)", "Up (4)", "Below a threshold (5)"]);
        // The zero is the most significant p, thus its gene takes the first name.
        const names = optionOf(series.find((entry) => entry.name === POINT_NAMES));
        expect(optionArray(names, "data").map((item) => item.name)).toEqual(["Zero1", "Kal1", "Ant2", "Hml", "sesB", "CG3770", "Oadh", "gas"]);
    });

    it("draws a stored zero one unit over the significance line where no finite p passes the line", () => {
        const rows: ChartRow[] = [
            { gene_symbol: "a", log2FoldChange: 2, padj: 0.5 },
            { gene_symbol: "z", log2FoldChange: 2, padj: 0 },
        ];
        const triangles = seriesOf(derive(block(), rows)).filter((entry) => entry.symbol === BELOW_RESOLUTION_SYMBOL);
        expect(triangles.map((entry) => entry.name)).toEqual(["Up (1)"]);
        expect(firstOf(triangles, "triangle").data).toEqual([{ name: "z", value: [2, -Math.log10(VOLCANO_P_THRESHOLD) + 1] }]);
    });

    it("derives the same bytes two times", () => {
        expect(JSON.stringify(derive())).toBe(JSON.stringify(derive()));
    });

    it("plots each coordinate as a number where the table gives its cells as text", () => {
        const text = ROWS.map((row) => Object.fromEntries(Object.entries(row).map(([key, cell]) => [key, String(cell)])));
        const points = seriesOf(derive(block(), text))
            .slice(0, 3)
            .flatMap((series) => optionList(series.data));
        const pairs = points.map((item) => (Array.isArray(item) ? optionList(item) : optionList(optionOf(item).value)));
        expect(pairs.length).toBe(17);
        expect(pairs.every((pair) => typeof pair[0] === "number" && typeof pair[1] === "number")).toBe(true);
        expect(pairs).toContainEqual([-4.619, -Math.log10(1.7e-159)]);
    });
});

describe("the volcano names at each size", () => {
    const option = derive();
    const x = optionAt(option, "xAxis");
    const peak = Math.max(...ROWS.flatMap((row) => (row.padj === "" || !(Number(row.padj) > 0) ? [] : [-Math.log10(Number(row.padj))])));
    const plot = { x: { min: optionNumber(x.min), max: optionNumber(x.max) }, y: { min: 0, max: niceCeiling(peak) } };

    const renders = sizeRenders(option, exportOption);

    for (const [kind, render, frame] of renders) {
        it(`prints no name over another name at the ${kind} size`, () => {
            const items = optionsOf(seriesOf(render).find((entry) => entry.name === POINT_NAMES)?.data ?? []);
            expect(items.length).toBeGreaterThan(0);
            const boxes = items.map((item) => {
                const [nameX, nameY] = optionPair(item.value);
                const placed: LeaderName = { x: nameX, y: nameY, side: labelSide(optionAt(item, "label")) };
                return leaderNameBox(placed, textOf(item.name), plot, frame);
            });
            for (const [index, box] of boxes.entries()) {
                for (const other of boxes.slice(index + 1)) expect(overlaps(box, other)).toBe(false);
            }
        });
    }

    it("refuses a p column of logarithms, and draws a p value of 0, of 1, and none", () => {
        const withP = (p: number | string): ChartRow[] => ROWS.map((row, index) => (index === 1 ? { ...row, padj: p } : row));

        expect(deriveChartOption(block(), withP(5.2), undefined, {}, OPTS)._unsafeUnwrapErr().detail).toBe(
            'The column "padj" holds 5.2, and a p value is from 0 to 1. Give the p value itself, not its logarithm.',
        );
        expect(deriveChartOption(block(), withP(-1), undefined, {}, OPTS).isErr()).toBe(true);
        for (const p of ["inf", "-Infinity", "1e309", "-1e309", Number.POSITIVE_INFINITY]) {
            expect(deriveChartOption(block(), withP(p), undefined, {}, OPTS)._unsafeUnwrapErr().detail).toContain(`holds ${String(p)}, and a p value`);
        }
        for (const p of [0, 1, "", "NA", Number.NaN]) expect(deriveChartOption(block(), withP(p), undefined, {}, OPTS).isOk()).toBe(true);
    });
});
