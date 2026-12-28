import { expect, test } from "bun:test";

import { DE_ROWS } from "../lib/de-run.js";
import { GENE_COUNT, geneOf } from "../lib/genes.js";

test("the canned run holds the counts that its synthesis states, with one row for each gene", () => {
    expect(DE_ROWS.filter((row) => row.log2FoldChange > 0)).toHaveLength(412);
    expect(DE_ROWS.filter((row) => row.log2FoldChange < 0)).toHaveLength(198);
    expect(new Set(DE_ROWS.map((row) => row.gene_id)).size).toBe(610);
    expect(DE_ROWS.map((row) => row.padj)).toEqual(DE_ROWS.map((row) => row.padj).toSorted((a, b) => a - b));
    expect(DE_ROWS.every((row) => row.padj < 0.05)).toBe(true);
});

test("each species names each gene of the fixtures one time", () => {
    for (const species of ["human", "mouse", "rat"] as const) {
        const genes = Array.from({ length: GENE_COUNT }, (_, i) => geneOf(i, species));
        expect(new Set(genes.map((gene) => gene.id)).size).toBe(GENE_COUNT);
        expect(new Set(genes.map((gene) => gene.symbol)).size).toBe(GENE_COUNT);
    }
});
