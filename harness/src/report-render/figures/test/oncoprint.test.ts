/**
 * The oncoprint figure: the glyph cells, the class colors, the top count bar, the right share bar with its
 * percent text, and the unaltered samples. The rows are an excerpt of the TCGA LAML table of the gallery.
 */

import { readFileSync } from "node:fs";

import { textOf } from "../../../lib/unknown-text.js";
import { describe, expect, it } from "bun:test";
import { isHexColor } from "../../../lib/test/text-shapes.js";

import type { ChartBlock } from "../../../contracts/report-blocks.js";
import { parseDelimited } from "../../../report-model/production-resolver.js";
import { deriveChartOption, deriveChart, type ChartRow, type EchartOption } from "../../chart.js";
import { CHART_BODY_PX, CHART_SLOT_LIMIT } from "../../design.js";
import { CELL_GLYPH_RENDERER } from "../../chart-renderers.js";
import { ALTERATION_CLASS_COLORS, CELL_GROUND_COLOR, ONCOPRINT_ROW_PX } from "../oncoprint.js";
import { optionArray, optionAt, optionList, optionNumbers, optionOf, optionStrings, seriesOf } from "../../test/options.js";

type Encoding = NonNullable<ChartBlock["encoding"]>;

/** Each mutation of eight genes in the leukemia cohort of TCGA, as the public MAF of maftools (`tcga_laml.maf`) has them. */
const MAF = new URL("../../__fixtures__/tcga-laml.maf", import.meta.url);

const HASH = `sha256:${"a".repeat(64)}`;

/** An oncoprint block over the LAML columns, with the given encoding. */
function oncoprint(encoding: Encoding, extra: Partial<ChartBlock> = {}): ChartBlock {
    return { kind: "chart", id: "onco", binding: { kind: "artifact-table", path: "oncoprint.csv", hash: HASH }, chartType: "oncoprint", encoding, ...extra };
}

/**
 * The excerpt: three genes over four samples. The sample TCGA-AB-2803 holds no alteration, thus its one row
 * names the first gene with an empty class. The rows list NPM1 first, thus the first appearance and the rank
 * order of the genes differ.
 */
const ROWS: ChartRow[] = [
    { gene: "NPM1", sample: "TCGA-AB-2945", variant_classification: "Frame_Shift_Ins", gene_rank: 3, sample_rank: 1 },
    { gene: "FLT3", sample: "TCGA-AB-2945", variant_classification: "Missense_Mutation", gene_rank: 1, sample_rank: 1 },
    { gene: "FLT3", sample: "TCGA-AB-2965", variant_classification: "In_Frame_Ins", gene_rank: 1, sample_rank: 2 },
    { gene: "DNMT3A", sample: "TCGA-AB-2945", variant_classification: "Missense_Mutation", gene_rank: 2, sample_rank: 1 },
    { gene: "DNMT3A", sample: "TCGA-AB-2965", variant_classification: "Missense_Mutation", gene_rank: 2, sample_rank: 2 },
    { gene: "FLT3", sample: "TCGA-AB-2803", variant_classification: "", gene_rank: 1, sample_rank: 160 },
    { gene: "DNMT3A", sample: "TCGA-AB-2802", variant_classification: "Silent", gene_rank: 2, sample_rank: 53 },
    { gene: "NPM1", sample: "TCGA-AB-2802", variant_classification: "Frame_Shift_Ins", gene_rank: 3, sample_rank: 53 },
    { gene: "NPM1", sample: "TCGA-AB-2965", variant_classification: "Frame_Shift_Ins", gene_rank: 3, sample_rank: 2 },
];

const RANKED: Encoding = {
    x: { column: "sample", orderBy: "sample_rank" },
    y: { column: "gene", orderBy: "gene_rank" },
    value: "variant_classification",
};

function derive(encoding: Encoding = RANKED, rows: ChartRow[] = ROWS): EchartOption {
    return deriveChartOption(oncoprint(encoding), rows)._unsafeUnwrap();
}

function axesOf(option: EchartOption, key: "xAxis" | "yAxis"): EchartOption[] {
    return optionArray(option, key);
}

/** The custom series of the matrix. */
function cellSeries(option: EchartOption): EchartOption {
    const found = seriesOf(option).find((entry) => entry.renderItem === CELL_GLYPH_RENDERER);
    if (found === undefined) throw new Error("no cell series");
    return found;
}

/** The class place of the cell of one sample and one gene, read through the axes of the matrix. */
function cellClass(option: EchartOption, sample: string, gene: string): number {
    const xAxis = axesOf(option, "xAxis")[0];
    const yAxis = axesOf(option, "yAxis")[0];
    if (xAxis === undefined || yAxis === undefined) throw new Error("the matrix holds a category axis of each kind");
    const samples = optionStrings(xAxis.data);
    const genes = optionStrings(yAxis.data);
    const cells = optionList(cellSeries(option).data).map((entry) => (Array.isArray(entry) ? optionNumbers(entry) : optionNumbers(optionOf(entry).value)));
    const item = cells.find((value) => value[0] === samples.indexOf(sample) && value[1] === genes.indexOf(gene));
    if (item === undefined) throw new Error(`no cell for ${sample} ${gene}`);
    const glyphClass = item[2];
    if (glyphClass === undefined) throw new Error(`no class for the cell of ${sample} ${gene}`);
    return glyphClass;
}

describe("the oncoprint figure", () => {
    it("draws one glyph cell for each gene and sample through the cell-glyph renderer", () => {
        const option = derive();
        const cells = cellSeries(option);
        expect(cells.type).toBe("custom");
        expect(optionList(cells.data)).toHaveLength(3 * 4);
        const payload = optionOf(cells.itemPayload);
        expect(payload.ground).toBe(CELL_GROUND_COLOR);
        expect(optionStrings(payload.colors)[cellClass(option, "TCGA-AB-2945", "FLT3")]).toBe(ALTERATION_CLASS_COLORS.Missense_Mutation);
        expect(optionStrings(payload.colors)[cellClass(option, "TCGA-AB-2965", "FLT3")]).toBe(ALTERATION_CLASS_COLORS.In_Frame_Ins);
        expect(cellClass(option, "TCGA-AB-2802", "FLT3")).toBe(-1);
    });

    it("gives each common class its fixed color, and an unknown class a palette color outside the map", () => {
        const option = derive();
        const payload = optionOf(cellSeries(option).itemPayload);
        const silent = optionStrings(payload.colors)[cellClass(option, "TCGA-AB-2802", "DNMT3A")];
        expect(Object.values(ALTERATION_CLASS_COLORS)).not.toContain(silent);
        expect(typeof silent === "string" && isHexColor(silent)).toBe(true);
        // The fixed map holds the common classes of the MAF standard.
        expect(Object.keys(ALTERATION_CLASS_COLORS)).toEqual([
            "Missense_Mutation",
            "Nonsense_Mutation",
            "Frame_Shift_Del",
            "Frame_Shift_Ins",
            "In_Frame_Del",
            "In_Frame_Ins",
            "Splice_Site",
            "Translation_Start_Site",
            "Nonstop_Mutation",
            "Multi_Hit",
        ]);
    });

    it("orders the genes and the samples by their order columns, the first gene at the top", () => {
        const option = derive();
        expect(axesOf(option, "yAxis")[0]).toMatchObject({ type: "category", inverse: true, data: ["FLT3", "DNMT3A", "NPM1"] });
        expect(axesOf(option, "xAxis")[0]?.data).toEqual(["TCGA-AB-2945", "TCGA-AB-2965", "TCGA-AB-2802", "TCGA-AB-2803"]);
    });

    it("keeps the first appearance of each category where the channel names no order", () => {
        const option = derive({ x: "sample", y: "gene", value: "variant_classification" });
        expect(axesOf(option, "yAxis")[0]?.data).toEqual(["NPM1", "FLT3", "DNMT3A"]);
    });

    it("draws the alteration count of each sample over the matrix, stacked by class", () => {
        const option = derive();
        const bars = seriesOf(option).filter((entry) => entry.type === "bar" && entry.xAxisIndex === 1);
        expect(bars.map((entry) => entry.name)).toEqual(["Missense Mutation", "Frame Shift Ins", "In Frame Ins", "Silent"]);
        for (const bar of bars) expect(bar.stack).toBe(bars[0]?.stack);
        // Each sample sums the classes of its altered genes, and the unaltered sample counts zero.
        const totals = [0, 1, 2, 3].map((place) =>
            bars.reduce((sum, bar) => {
                const cell = optionList(bar.data)[place];
                return sum + (typeof cell === "number" ? cell : 0);
            }, 0),
        );
        expect(totals).toEqual([3, 3, 2, 0]);
        expect(axesOf(option, "xAxis")[1]).toMatchObject({ gridIndex: 1, data: axesOf(option, "xAxis")[0]?.data });
    });

    it("draws the share of altered samples of each gene at the right, with its percent text over every sample", () => {
        const option = derive();
        const share = seriesOf(option).find((entry) => entry.type === "bar" && entry.xAxisIndex === 2);
        expect(share).toBeDefined();
        // Four samples hold the denominator, the unaltered one included.
        const data = optionList(share?.data).map((item) => optionOf(item));
        expect(data.map((item) => item.value)).toEqual([0.5, 0.75, 0.75]);
        expect(data.map((item) => optionAt(item, "label").formatter)).toEqual(["50%", "75%", "75%"]);
        expect(axesOf(option, "yAxis")[2]).toMatchObject({ gridIndex: 2, inverse: true, data: ["FLT3", "DNMT3A", "NPM1"] });
    });

    it("hides the sample names, and the axis title states the sample count", () => {
        const option = derive();
        const samples = axesOf(option, "xAxis")[0];
        expect(samples?.axisLabel).toMatchObject({ show: false });
        expect(samples?.name).toBe("sample (n = 4)");
    });

    it("names the legend by the classes, and draws no legend entry for the cells or the share", () => {
        const option = derive();
        const legend = optionAt(option, "legend");
        expect(optionArray(legend, "data").map((entry) => entry.name)).toEqual(["Missense Mutation", "Frame Shift Ins", "In Frame Ins", "Silent"]);
    });

    describe("over a real MAF, with more than one mutation of a gene in a sample", () => {
        const maf = parseDelimited(readFileSync(MAF, "utf8"), "\t") ?? [];
        const option = derive({ x: "Tumor_Sample_Barcode", y: "Hugo_Symbol", value: "Variant_Classification" }, maf);

        /** The colors of one cell from the top down, and its text. */
        function drawnCell(gene: string, sample: string): { readonly colors: (string | undefined)[]; readonly text: string } {
            const cells = cellSeries(option);
            const payload = optionOf(cells.itemPayload);
            const colors = optionStrings(payload.colors);
            const cell = optionList(cells.data)
                .flatMap((entry) => (Array.isArray(entry) ? [] : [optionOf(entry)]))
                .find(({ name }) => textOf(name).startsWith(`${gene}, ${sample}: `));
            const places = optionNumbers(cell?.value).slice(2);
            return { colors: places.map((at) => colors[at]), text: textOf(cell?.name) };
        }
        const { Missense_Mutation, Splice_Site, Nonsense_Mutation, Multi_Hit, Frame_Shift_Ins } = ALTERATION_CLASS_COLORS;

        it("draws two types over each other, in the order of the legend", () => {
            expect(drawnCell("DNMT3A", "TCGA-AB-2891")).toEqual({
                colors: [Missense_Mutation, Splice_Site],
                text: "DNMT3A, TCGA-AB-2891: Missense Mutation, Splice Site",
            });
            // The file has the splice site of this sample first.
            expect(drawnCell("DNMT3A", "TCGA-AB-2898").colors).toEqual([Missense_Mutation, Splice_Site]);
            // Three mutations of two types.
            expect(drawnCell("TET2", "TCGA-AB-2865").colors).toEqual([Nonsense_Mutation, Frame_Shift_Ins]);
        });

        it("draws more than two types as a multi hit, and names each type", () => {
            expect(drawnCell("CEBPA", "TCGA-AB-2845")).toEqual({
                colors: [Multi_Hit],
                text: "CEBPA, TCGA-AB-2845: Multi Hit (Missense Mutation, Frame Shift Del, In Frame Ins)",
            });
            expect(optionArray(optionAt(option, "legend"), "data").map(({ name }) => name)).toContain("Multi Hit");
        });

        it("draws a stated multi hit as it is, also beside another class", () => {
            const stated = [...ROWS, { gene: "FLT3", sample: "TCGA-AB-2945", variant_classification: "Multi_Hit", gene_rank: 1, sample_rank: 1 }];
            const cells = cellSeries(derive(RANKED, stated));
            const colors = optionStrings(optionOf(cells.itemPayload).colors);
            expect(colors[cellClass(derive(RANKED, stated), "TCGA-AB-2945", "FLT3")]).toBe(Multi_Hit);
            expect(JSON.stringify(cells.data)).toContain("FLT3, TCGA-AB-2945: Multi Hit (Missense Mutation)");
        });

        // An app draws the option with the harness that it holds, and an older one reads three values of an item.
        it("gives an older app one of the two types of a cell", () => {
            const colors = optionStrings(optionOf(cellSeries(option).itemPayload).colors);
            expect(colors[cellClass(option, "TCGA-AB-2891", "DNMT3A")]).toBe(Missense_Mutation);
            const altered = optionList(cellSeries(option).data).flatMap((entry) => (Array.isArray(entry) ? [] : [optionNumbers(optionOf(entry).value)]));
            expect(altered.length).toBeGreaterThan(0);
            expect(altered.filter((value) => colors[value[2] ?? -1] === undefined)).toEqual([]);
        });

        it("keeps the series of a matrix with one class in each cell", () => {
            const cells = cellSeries(derive());
            expect(JSON.stringify(cells)).not.toContain("dimensions");
            expect(Object.keys(optionOf(cells.itemPayload))).toEqual(["colors", "ground"]);
        });

        it("bounds the text of a cell", () => {
            const long = (name: string): ChartRow => ({ gene: "KIT", sample: "S1", variant_classification: name.repeat(5_000) });
            const rows = [long("a"), long("b"), long("c")];
            const cells = optionList(cellSeries(derive({ x: "sample", y: "gene", value: "variant_classification" }, rows)).data);
            expect(textOf(optionOf(cells[0]).name).length).toBeLessThan(700);
        });

        it("draws two mutations of one type as this type", () => {
            const twice = maf.filter((row) => row.Hugo_Symbol === "KIT" && row.Tumor_Sample_Barcode === "TCGA-AB-2843");
            expect(twice.map((row) => row.Variant_Classification)).toEqual(["Missense_Mutation", "Missense_Mutation"]);
            expect(drawnCell("KIT", "TCGA-AB-2843")).toEqual({ colors: [Missense_Mutation], text: "KIT, TCGA-AB-2843: Missense Mutation" });
        });

        it("counts each mutation over the matrix, and each altered sample one time at the right", () => {
            const counts = seriesOf(option).filter((entry) => entry.stack !== undefined);
            const drawn = counts.flatMap((entry) => optionList(entry.data)).reduce((sum: number, count) => sum + (typeof count === "number" ? count : 0), 0);
            expect(drawn).toBe(maf.length);
            const place = optionStrings(axesOf(option, "xAxis")[0]?.data).indexOf("TCGA-AB-2845");
            const own = counts.flatMap(({ name, data }) => (typeof optionList(data)[place] === "number" ? [[name, optionList(data)[place]]] : []));
            const named = maf
                .filter((row) => row.Tumor_Sample_Barcode === "TCGA-AB-2845")
                .map((row) => String(row.Variant_Classification).replaceAll("_", " "));
            expect(new Map(own.map(([name, count]) => [name, count]))).toEqual(
                new Map(named.map((name) => [name, named.filter((other) => other === name).length])),
            );
            const samples = new Set(maf.map((row) => row.Tumor_Sample_Barcode));
            const altered = new Set(maf.filter((row) => row.Hugo_Symbol === "TET2").map((row) => row.Tumor_Sample_Barcode));
            const genes = optionStrings(axesOf(option, "yAxis")[0]?.data);
            const shares = optionList(seriesOf(option).find((entry) => entry.xAxisIndex === 2)?.data).map((entry) => optionOf(entry).value);
            expect(shares[genes.indexOf("TET2")]).toBe(altered.size / samples.size);
        });
    });

    /** `genes` genes over `samples` samples. Each gene is altered in one sample, and each of the last three genes in all of them. */
    function matrixRows(genes: number, samples: number): ChartRow[] {
        const sampleNames = Array.from({ length: samples }, (_, index) => `S${index}`);
        return Array.from({ length: genes }, (_, index) => index).flatMap((index) =>
            (index >= genes - 3 ? sampleNames : [`S${index % samples}`]).map((sample) => ({
                gene: `G${index}`,
                sample,
                variant_classification: "Missense_Mutation",
            })),
        );
    }

    it("keeps the most altered genes of a whole MAF, and says how many", () => {
        const rows = matrixRows(1611, 193);
        const { option, cut } = deriveChart(oncoprint({ x: "sample", y: "gene", value: "variant_classification" }), rows)._unsafeUnwrap();
        const [sampleAxis, geneAxis] = [axesOf(option, "xAxis")[0], axesOf(option, "yAxis")[0]];

        const genes = optionStrings(geneAxis?.data);
        expect(genes).toHaveLength(518);
        expect(genes.length * 193).toBeLessThanOrEqual(CHART_SLOT_LIMIT);
        expect(genes.slice(0, 2)).toEqual(["G0", "G1"]);
        expect(genes.slice(-4)).toEqual(["G514", "G1608", "G1609", "G1610"]);
        expect(cut).toBe("the 518 most altered of 1611 genes");
        expect(sampleAxis?.name).toBe("sample (n = 193), the 518 most altered of 1611 genes");
    });

    it("says nothing of a cut for a matrix that a chart holds", () => {
        expect(deriveChart(oncoprint(RANKED), ROWS)._unsafeUnwrap().cut).toBeUndefined();
    });

    it("refuses more samples than a chart holds for one gene, and names the count", () => {
        const rows = matrixRows(1, CHART_SLOT_LIMIT + 1);
        expect(deriveChartOption(oncoprint({ x: "sample", y: "gene", value: "variant_classification" }), rows)._unsafeUnwrapErr()).toEqual({
            blockId: "onco",
            kind: "invalid-chart-input",
            detail: `The oncoprint holds 100001 samples. A chart holds ${CHART_SLOT_LIMIT} at most, thus a table of fewer samples serves the reader.`,
        });
    });

    it("refuses a block with no class channel", () => {
        expect(deriveChartOption(oncoprint({ x: "sample", y: "gene" }), ROWS)._unsafeUnwrapErr().detail).toBe(
            'The oncoprint figure needs a column for the "value" channel.',
        );
    });

    it("refuses a transform on a category channel", () => {
        expect(
            deriveChartOption(oncoprint({ x: { column: "sample", transform: "rank" }, y: "gene", value: "variant_classification" }), ROWS)._unsafeUnwrapErr()
                .detail,
        ).toBe('The oncoprint reads the "x" column as categories, thus the channel takes no transform.');
    });

    it("refuses an order on the class channel", () => {
        expect(
            deriveChartOption(oncoprint({ ...RANKED, value: { column: "variant_classification", orderBy: "gene_rank" } }), ROWS)._unsafeUnwrapErr().detail,
        ).toBe('The "value" channel draws no category axis, thus it takes no "orderBy".');
    });

    describe("the annotation tracks", () => {
        const SUBTYPE: Record<string, string> = { "TCGA-AB-2945": "M1", "TCGA-AB-2965": "M2", "TCGA-AB-2802": "M1", "TCGA-AB-2803": "M4" };
        const rows = ROWS.map((row) => {
            const subtype = SUBTYPE[String(row.sample)];
            if (subtype === undefined) throw new Error(`the track table holds no subtype for ${String(row.sample)}`);
            return { ...row, subtype };
        });

        it("draws each track as one strip of category colors under the matrix, and the legend names each value", () => {
            const option = derive({ ...RANKED, tracks: ["subtype"] }, rows);
            expect(optionArray(option, "grid")).toHaveLength(4);
            const strips = seriesOf(option).filter((entry) => entry.xAxisIndex === 3);
            expect(strips.map((entry) => entry.name)).toEqual(["M1", "M2", "M4"]);
            expect(strips.every((entry) => entry.renderItem === CELL_GLYPH_RENDERER)).toBe(true);
            // Each strip cell is the ground of its value color alone: the first and the third sample hold M1.
            expect(strips[0]?.data).toEqual([
                [0, 0, -1],
                [2, 0, -1],
            ]);
            const grounds = strips.map((entry) => optionOf(entry.itemPayload).ground);
            expect(new Set(grounds).size).toBe(3);
            expect(axesOf(option, "yAxis")[3]).toMatchObject({ gridIndex: 3, data: ["subtype"] });
            // The sample title moves under the strips.
            const matrix = axesOf(option, "xAxis")[0];
            if (matrix === undefined) throw new Error("the matrix holds no category axis");
            expect(matrix.name).toBeUndefined();
            expect(axesOf(option, "xAxis")[3]?.name).toBe("sample (n = 4)");
            const legend = optionArray(optionAt(option, "legend"), "data").map((entry) => entry.name);
            expect(legend.slice(-3)).toEqual(["M1", "M2", "M4"]);
        });

        it("refuses a track column that holds two values for one sample", () => {
            const mixed = rows.map((row, index) => (index === 1 ? { ...row, subtype: "M5" } : row));
            expect(deriveChartOption(oncoprint({ ...RANKED, tracks: ["subtype"] }), mixed)._unsafeUnwrapErr().detail).toBe(
                'The track column "subtype" holds two values for the sample "TCGA-AB-2945". A track draws one value for each sample.',
            );
        });
    });
});

describe("the height of an oncoprint of many genes", () => {
    /** Twenty genes over forty samples, each sample altered in one gene. */
    function cohort(tracks: boolean): ChartRow[] {
        const rows: ChartRow[] = [];
        for (let sample = 0; sample < 40; sample += 1) {
            const gene = sample % 20;
            rows.push({
                gene: `G${gene}`,
                sample: `S${sample}`,
                variant_classification: "Missense_Mutation",
                gene_rank: gene,
                sample_rank: sample,
                burden: sample % 2 === 0 ? "High" : "Low",
            });
        }
        return tracks ? rows : rows.map(({ burden: _burden, ...row }) => row);
    }

    /** The height of one gene row on the page, in pixels. */
    function rowPx(encoding: Encoding, rows: ChartRow[]): number {
        const render = deriveChart(oncoprint(encoding), rows, undefined)._unsafeUnwrap();
        const matrix = optionArray(render.option, "grid")[0];
        if (matrix === undefined) throw new Error("the oncoprint holds no grid");
        const share = 100 - Number.parseFloat(textOf(matrix.top)) - Number.parseFloat(textOf(matrix.bottom));
        return (render.bodyPx * share) / 100 / 20;
    }

    it("states a body tall enough that each gene row takes one line of text, with and with no track", () => {
        expect(rowPx(RANKED, cohort(false))).toBeGreaterThanOrEqual(ONCOPRINT_ROW_PX);
        expect(rowPx({ ...RANKED, tracks: ["burden"] }, cohort(true))).toBeGreaterThanOrEqual(ONCOPRINT_ROW_PX);
    });

    it("keeps the default body for a few genes", () => {
        expect(deriveChart(oncoprint(RANKED), ROWS, undefined)._unsafeUnwrap().bodyPx).toBe(CHART_BODY_PX);
    });
});
