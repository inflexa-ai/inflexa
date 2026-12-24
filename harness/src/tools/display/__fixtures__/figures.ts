/** One call of each figure type, with the rows of its files. */

import type { ChartRow } from "../../../report-render/chart.js";
import type { FigureInput } from "../draw-figure.js";

export type FigureCase = { readonly figure: FigureInput; readonly files: Readonly<Record<string, readonly ChartRow[]>> };

const GENES = ["ISG15", "IFIT1", "MYC", "CCND1"];
const SAMPLES = ["C1", "C2", "T1", "T2"];
const VISITS = [0, 6, 12, 18, 24];

export const FIGURE_CASES: readonly FigureCase[] = [
    {
        figure: {
            type: "heatmap",
            dataPath: "expression.csv",
            x: "sample",
            y: "gene",
            value: "z",
            tracks: ["condition"],
            trees: { y: { dataPath: "gene-tree.csv", parent: "parent", child: "child", height: "height" } },
            labels: { z: "Row z-score" },
        },
        files: {
            "expression.csv": GENES.flatMap((gene, g) =>
                SAMPLES.map((sample, s) => ({ sample, gene, z: (g < 2 ? 1 : -1) * (s < 2 ? -1.2 : 1.1) + s / 10, condition: s < 2 ? "control" : "treated" })),
            ),
            "gene-tree.csv": [
                { parent: "n1", child: "ISG15", height: 0.4 },
                { parent: "n1", child: "IFIT1", height: 0.4 },
                { parent: "n2", child: "MYC", height: 0.7 },
                { parent: "n2", child: "CCND1", height: 0.7 },
                { parent: "root", child: "n1", height: 2.1 },
                { parent: "root", child: "n2", height: 2.1 },
            ],
        },
    },
    {
        figure: { type: "upset", dataPath: "membership.csv", x: "gene", group: "contrast" },
        files: {
            "membership.csv": Array.from({ length: 30 }, (_, i) => i).flatMap((i) =>
                ["6 h", "24 h", "48 h"].filter((_, set) => i % (set + 2) === 0).map((contrast) => ({ gene: `G${String(i)}`, contrast })),
            ),
        },
    },
    {
        figure: {
            type: "km",
            dataPath: "survival.csv",
            x: "months",
            y: "survival",
            group: "arm",
            low: "low",
            high: "high",
            censor: "censored",
            risk: "at_risk",
        },
        files: {
            "survival.csv": ["treated", "control"].flatMap((arm, a) =>
                VISITS.map((months, v) => {
                    const survival = 1 - v * (a === 0 ? 0.05 : 0.12);
                    return {
                        months,
                        survival,
                        arm,
                        low: Math.max(0, survival - 0.05),
                        high: Math.min(1, survival + 0.05),
                        censored: v % 2,
                        at_risk: 97 - 9 * (v + a * v),
                    };
                }),
            ),
        },
    },
    {
        figure: { type: "violin", dataPath: "scores.csv", x: "cell_type", y: "score" },
        files: {
            "scores.csv": Array.from({ length: 90 }, (_, i) => ({
                cell_type: ["T cell", "B cell", "NK cell"][i % 3] ?? "",
                score: Math.sin(i * 7.1) + (i % 3),
            })),
        },
    },
    {
        figure: { type: "forest", dataPath: "effects.csv", y: "term", x: "hazard_ratio", low: "low", high: "high", p: "p" },
        files: {
            "effects.csv": [
                { term: "Age over 65", hazard_ratio: 1.42, low: 1.1, high: 1.83, p: 0.007 },
                { term: "Stage III", hazard_ratio: 2.05, low: 1.48, high: 2.84, p: 0.00002 },
                { term: "Treatment", hazard_ratio: 0.64, low: 0.47, high: 0.87, p: 0.004 },
            ],
        },
    },
    {
        figure: { type: "dotplot", dataPath: "enrichment.csv", y: "pathway", x: "gene_ratio", size: "count", color: "padj" },
        files: {
            "enrichment.csv": ["Interferon response", "Cell cycle", "Hypoxia", "Apoptosis"].map((pathway, i) => ({
                pathway,
                gene_ratio: 0.31 - i * 0.06,
                count: 42 - i * 9,
                padj: 0.0004 * 6 ** i,
            })),
        },
    },
];
