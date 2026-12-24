/**
 * The MA figure: the log mean axis, the significant points in blue over the gray null points, the line at
 * zero, and the symmetric effect axis.
 */

import { textOf } from "../../../lib/unknown-text.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { describe, expect, it } from "bun:test";

import type { ChartBlock } from "../../../contracts/report-blocks.js";
import { deriveChartOption, type ChartOpts, type ChartRow, type EchartOption } from "../../chart.js";
import { CHART_PALETTE, MUTED_CHART_COLOR } from "../../design.js";
import { DENSE_NULL_Z } from "../dense.js";
import { FIGURE_MODULES } from "../index.js";
import { MA_FIGURE, MA_P_THRESHOLD } from "../ma.js";
import { markLineData, optionArray, optionAt, seriesOf } from "../../test/options.js";

type Encoding = NonNullable<ChartBlock["encoding"]>;

const HASH = `sha256:${"c".repeat(64)}`;
const OPTS: ChartOpts = { figures: { ma: MA_FIGURE } };
const ENCODING: Encoding = { x: "baseMean", y: "log2FoldChange", p: "padj", label: "gene_symbol" };

function block(encoding: Encoding = ENCODING, extra: Partial<ChartBlock> = {}): ChartBlock {
    return {
        kind: "chart",
        id: "m1",
        binding: { kind: "artifact-table", path: "bulk_rnaseq/de_results.csv", hash: HASH },
        chartType: "ma",
        encoding,
        ...extra,
    };
}

/**
 * An excerpt of the pasilla table: two strong genes, a gene with no adjusted p, a gene near the cut, a gene
 * with a mean of zero, and two null genes.
 */
const ROWS: ChartRow[] = [
    { gene_symbol: "Kal1", baseMean: 730.6, log2FoldChange: -4.619, padj: 1.7e-159 },
    { gene_symbol: "Ant2", baseMean: 1501.4, log2FoldChange: 2.9, padj: 8.17e-110 },
    { gene_symbol: "a", baseMean: 95.14, log2FoldChange: 0.0023, padj: 0.997 },
    { gene_symbol: "abd-A", baseMean: 1.0565, log2FoldChange: -0.491, padj: "" },
    { gene_symbol: "CG1", baseMean: 0.87, log2FoldChange: 0.3, padj: 0.08 },
    { gene_symbol: "CG2", baseMean: 0, log2FoldChange: 1.2, padj: 0.5 },
    { gene_symbol: "sesB", baseMean: 196242.6, log2FoldChange: 0.1, padj: 0.2 },
];

function derive(chartBlock: ChartBlock = block(), rows: readonly ChartRow[] = ROWS): EchartOption {
    return deriveChartOption(chartBlock, rows, undefined, {}, OPTS)._unsafeUnwrap();
}

function firstTwo(option: EchartOption): [EchartOption, EchartOption] {
    const [significant, rest] = seriesOf(option);
    if (significant === undefined || rest === undefined) throw new Error("the ma chart holds two series");
    return [significant, rest];
}

function names(series: EchartOption): string[] {
    return optionArray(series, "data").map((item) => textOf(item.name));
}

/** The item style of one series, with its members narrowed. */
function styleOf(series: EchartOption): Record<string, unknown> {
    const style = parseUnknownRecord(series.itemStyle);
    if (style === undefined) throw new Error("the series holds no item style");
    return style;
}

describe("the MA figure", () => {
    it("registers in the figure registry", () => {
        expect(FIGURE_MODULES.ma).toBe(MA_FIGURE);
    });

    it("draws the mean on a log axis that ends at the decades around the positive means", () => {
        const x = optionAt(derive(), "xAxis");
        expect(x.type).toBe("log");
        expect(x.min).toBe(0.1);
        expect(x.max).toBe(1e6);
    });

    it("draws the significant points in blue over the gray null points, split by the p column at the default cut", () => {
        const [significant, rest] = firstTwo(derive());
        expect(MA_P_THRESHOLD).toBe(0.1);
        expect(significant.name).toBe("padj < 0.1");
        expect(rest.name).toBe("Not significant");
        const significantStyle = styleOf(significant);
        expect(significantStyle.color).toBe(CHART_PALETTE[0]);
        expect(significantStyle.opacity).toBeTypeOf("number");
        const restStyle = styleOf(rest);
        expect(restStyle.color).toBe(MUTED_CHART_COLOR);
        expect(restStyle.opacity).toBeTypeOf("number");
        expect(rest.z).toBe(DENSE_NULL_Z);
        expect(names(significant)).toEqual(["Kal1", "Ant2", "CG1"]);
        // A gene with no adjusted p draws gray, as DESeq2 draws it. A mean of zero has no place on a log axis.
        expect(names(rest)).toEqual(["a", "abd-A", "sesB"]);
    });

    it("draws a line at zero, and the effect axis symmetric around zero", () => {
        const option = derive();
        const lines = seriesOf(option).flatMap((series) => markLineData(series));
        expect(lines).toEqual([{ yAxis: 0, label: { show: false } }]);
        const y = optionAt(option, "yAxis");
        expect(y.min).toBe(-5);
        expect(y.max).toBe(5);
    });

    it("moves the split with a declared significance cut", () => {
        const [significant, rest] = firstTwo(derive(block(ENCODING, { thresholds: { significance: 0.05 } })));
        expect(significant.name).toBe("padj < 0.05");
        expect(names(significant)).toEqual(["Kal1", "Ant2"]);
        expect(names(rest)).toEqual(["a", "abd-A", "CG1", "sesB"]);
    });

    it("refuses an effect cut, because the figure splits its rows by the p column alone", () => {
        const problem = deriveChartOption(block(ENCODING, { thresholds: { significance: 0.05, effect: 1 } }), ROWS, undefined, {}, OPTS)._unsafeUnwrapErr();
        expect(problem.detail).toBe("The ma chart reads the significance cut alone. Omit the effect cut.");
    });

    it("refuses a transform on the mean, because the figure draws the mean on a log axis", () => {
        const problem = deriveChartOption(block({ ...ENCODING, x: { column: "baseMean", transform: "log10" } }), ROWS, undefined, {}, OPTS)._unsafeUnwrapErr();
        expect(problem.detail).toBe('The ma figure draws the "x" channel on a log axis, thus it takes no transform.');
    });

    it("draws one series in the palette when the block names no p column", () => {
        const series = seriesOf(derive(block({ x: "baseMean", y: "log2FoldChange" })));
        expect(series.length).toBe(1);
        expect(series[0]?.name).toBe("log2FoldChange");
    });

    it("derives the same bytes two times", () => {
        expect(JSON.stringify(derive())).toBe(JSON.stringify(derive()));
    });

    it("refuses a p column of logarithms, and draws a p value of 0, of 1, and none", () => {
        const withP = (p: number | ""): ChartRow[] => ROWS.map((row, index) => (index === 1 ? { ...row, padj: p } : row));

        expect(deriveChartOption(block(), withP(5.2), undefined, {}, OPTS)._unsafeUnwrapErr().detail).toBe(
            'The column "padj" holds 5.2, and a p value is from 0 to 1. Give the p value itself, not its logarithm.',
        );
        expect(deriveChartOption(block(), withP(-1), undefined, {}, OPTS).isErr()).toBe(true);
        for (const p of [0, 1, ""] as const) expect(deriveChartOption(block(), withP(p), undefined, {}, OPTS).isOk()).toBe(true);
    });
});
