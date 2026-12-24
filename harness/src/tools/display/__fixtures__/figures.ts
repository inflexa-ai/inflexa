/** One view of each figure type, with the rows of its files. */

import type { ChartRow } from "../../../report-render/chart.js";
import type { ViewInput } from "../../../contracts/view.js";

type TableView = Extract<ViewInput, { kind: "table" }>;

export type FigureCase = {
    readonly view: TableView & { readonly chart: NonNullable<TableView["chart"]> };
    readonly files: Readonly<Record<string, readonly ChartRow[]>>;
};

const GENES = ["ISG15", "IFIT1", "MYC", "CCND1"];
const SAMPLES = ["C1", "C2", "T1", "T2"];
const VISITS = [0, 6, 12, 18, 24];

export function contrastRows(genes: number): ChartRow[] {
    return Array.from({ length: genes }, (_, i) => {
        const log2_fold_change = Number((Math.sin(i * 12.9898) * 4).toFixed(3));
        const strength = Math.abs(log2_fold_change) * (1 + (i % 3));
        return { gene: `GENE${String(i)}`, base_mean: 10 + ((i * 97) % 5_000), log2_fold_change, padj: Number((10 ** -strength).toPrecision(3)) };
    });
}

export const FIGURE_CASES: readonly FigureCase[] = [
    {
        view: {
            kind: "table",
            source: { path: "expression.csv" },
            chart: {
                type: "heatmap",
                x: "sample",
                y: "gene",
                value: "z",
                tracks: ["condition"],
                trees: { y: { dataPath: "gene-tree.csv", parent: "parent", child: "child", height: "height" } },
            },
            columnNames: [{ column: "z", name: "Row z-score" }],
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
        view: { kind: "table", source: { path: "membership.csv" }, chart: { type: "upset", x: "gene", group: "contrast" } },
        files: {
            "membership.csv": Array.from({ length: 30 }, (_, i) => i).flatMap((i) =>
                ["6 h", "24 h", "48 h"].filter((_, set) => i % (set + 2) === 0).map((contrast) => ({ gene: `G${String(i)}`, contrast })),
            ),
        },
    },
    {
        view: {
            kind: "table",
            source: { path: "survival.csv" },
            chart: {
                type: "km",
                x: "months",
                y: "survival",
                group: "arm",
                low: "low",
                high: "high",
                censor: "censored",
                risk: "at_risk",
            },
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
        view: { kind: "table", source: { path: "scores.csv" }, chart: { type: "violin", x: "cell_type", y: "score" } },
        files: {
            "scores.csv": Array.from({ length: 90 }, (_, i) => ({
                cell_type: ["T cell", "B cell", "NK cell"][i % 3] ?? "",
                score: Math.sin(i * 7.1) + (i % 3),
            })),
        },
    },
    {
        view: { kind: "table", source: { path: "effects.csv" }, chart: { type: "forest", y: "term", x: "hazard_ratio", low: "low", high: "high", p: "p" } },
        files: {
            "effects.csv": [
                { term: "Age over 65", hazard_ratio: 1.42, low: 1.1, high: 1.83, p: 0.007 },
                { term: "Stage III", hazard_ratio: 2.05, low: 1.48, high: 2.84, p: 0.00002 },
                { term: "Treatment", hazard_ratio: 0.64, low: 0.47, high: 0.87, p: 0.004 },
            ],
        },
    },
    {
        view: { kind: "table", source: { path: "enrichment.csv" }, chart: { type: "dotplot", y: "pathway", x: "gene_ratio", size: "count", color: "padj" } },
        files: {
            "enrichment.csv": ["Interferon response", "Cell cycle", "Hypoxia", "Apoptosis"].map((pathway, i) => ({
                pathway,
                gene_ratio: 0.31 - i * 0.06,
                count: 42 - i * 9,
                padj: 0.0004 * 6 ** i,
            })),
        },
    },
    {
        view: {
            kind: "table",
            source: { path: "contrast.csv" },
            chart: { type: "volcano", x: "log2_fold_change", y: "padj", label: "gene", thresholds: { significance: 0.01, effect: 1.5 } },
        },
        files: { "contrast.csv": contrastRows(60) },
    },
    {
        view: {
            kind: "table",
            source: { path: "contrast.csv" },
            chart: { type: "ma", x: "base_mean", y: "log2_fold_change", p: "padj", thresholds: { significance: 0.01 } },
        },
        files: { "contrast.csv": contrastRows(60) },
    },
    {
        view: { kind: "table", source: { path: "gwas.csv" }, chart: { type: "manhattan", x: "position", y: "p", group: "chromosome", label: "variant" } },
        files: {
            "gwas.csv": Array.from({ length: 90 }, (_, i) => ({
                variant: `rs${String(1000 + i)}`,
                chromosome: String(1 + Math.floor(i / 30)),
                position: i * 1_000_000,
                p: i === 40 ? 2e-11 : 1 / (1 + ((i * 37) % 90)),
            })),
        },
    },
    {
        view: { kind: "table", source: { path: "qq.csv" }, chart: { type: "qq", x: "expected", y: "observed", low: "low", high: "high" } },
        files: {
            "qq.csv": Array.from({ length: 40 }, (_, i) => {
                const expected = (40 - i) / 10;
                return { expected, observed: expected * (i < 5 ? 1.4 : 1), low: expected * 0.8, high: expected * 1.2 };
            }),
        },
    },
    {
        view: {
            kind: "table",
            source: { path: "scores.csv" },
            chart: { type: "pca", x: "PC1", y: "PC2", group: "condition", shape: "batch", label: "sample" },
            columnNames: [{ column: "PC1", name: "PC1 (41%)" }],
        },
        files: {
            "scores.csv": Array.from({ length: 12 }, (_, i) => ({
                sample: `S${String(i + 1)}`,
                condition: i < 6 ? "control" : "treated",
                batch: `batch ${String(1 + (i % 2))}`,
                PC1: (i < 6 ? -4 : 4) + (i % 5) / 2,
                PC2: ((i * 7) % 12) / 3 - 2,
            })),
        },
    },
    {
        view: { kind: "table", source: { path: "roc.csv" }, chart: { type: "roc", x: "false_positive_rate", y: "true_positive_rate", group: "model" } },
        files: {
            "roc.csv": ["Signature (AUC 0.80)", "Age (AUC 0.60)"].flatMap((model, m) =>
                Array.from({ length: 11 }, (_, i) => ({ model, false_positive_rate: i / 10, true_positive_rate: (i / 10) ** (m === 0 ? 0.25 : 0.67) })),
            ),
        },
    },
    {
        view: {
            kind: "table",
            source: { path: "running.csv" },
            chart: { type: "gsea", x: "rank", y: "running_score", group: "pathway", hit: "in_set", metric: "statistic" },
        },
        files: {
            "running.csv": Array.from({ length: 50 }, (_, i) => ({
                pathway: "Interferon response",
                rank: i + 1,
                running_score: i < 10 ? (i + 1) / 14 : (50 - i) / 56,
                in_set: i < 10 ? 1 : 0,
                statistic: 3 - (6 * i) / 49,
            })),
        },
    },
    {
        view: { kind: "table", source: { path: "flows.csv" }, chart: { type: "sankey", x: "from", y: "to", value: "patients", group: "arm" } },
        files: {
            "flows.csv": [
                { from: "Baseline: responder", to: "Week 12: responder", patients: 30, arm: "Treatment" },
                { from: "Baseline: responder", to: "Week 12: progression", patients: 12, arm: "Control" },
                { from: "Baseline: stable", to: "Week 12: responder", patients: 8, arm: "Treatment" },
                { from: "Baseline: stable", to: "Week 12: progression", patients: 25, arm: "Control" },
            ],
        },
    },
];
