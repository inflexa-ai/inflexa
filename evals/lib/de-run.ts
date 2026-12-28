/** The canned differential expression run: its results table, and its synthesis as the harness stores it. */

import type { RunSynthesis } from "@inflexa-ai/harness/schemas/run-synthesis.js";

import { seededRandom } from "./random.js";

export type DeRow = { readonly gene_id: string; readonly symbol: string; readonly log2FoldChange: number; readonly padj: number };

const GENES = 610;
const DOWN = 198;

/** The strongest genes, all up. The synthesis of the run names the first three. */
const LEADERS: readonly DeRow[] = [
    { gene_id: "ENSG00000187608", symbol: "ISG15", log2FoldChange: 4.02, padj: 1.31e-38 },
    { gene_id: "ENSG00000157601", symbol: "MX1", log2FoldChange: 3.57, padj: 4.86e-37 },
    { gene_id: "ENSG00000185745", symbol: "IFIT1", log2FoldChange: 3.13, padj: 2.07e-35 },
    { gene_id: "ENSG00000089127", symbol: "OAS1", log2FoldChange: 2.21, padj: 7.42e-35 },
    { gene_id: "ENSG00000134321", symbol: "RSAD2", log2FoldChange: 2.58, padj: 3.9e-34 },
];

const UP_SYMBOLS =
    "IFIT3 IFIT2 IFI44L IFI6 OAS2 OAS3 OASL IFI27 IRF7 STAT1 DDX58 IFIH1 HERC5 USP18 CMPK2 XAF1 SAMD9L PARP9 DTX3L EPSTI1 LGALS3BP PLSCR1 BST2 TRIM22 GBP1 CXCL10 SP100 ISG20 IFI35 UBE2L6 ZNFX1 HELZ2 LAMP3 SAMD9 TAP1 PSMB9 STAT2 IRF9 NMI ADAR".split(
        " ",
    );
const DOWN_SYMBOLS =
    "MKI67 TOP2A CCNB1 CDK1 BUB1 AURKA PLK1 CENPF TYMS RRM2 MCM2 MCM5 E2F1 CCNA2 KIF11 NUSAP1 TPX2 HMMR ASPM PCNA LDLR HMGCS1 SQLE INSIG1 FADS2 IDI1 MYC CCND1 ID1 ID3".split(
        " ",
    );

function deRows(): DeRow[] {
    const random = seededRandom(11);
    const count = GENES - LEADERS.length;
    const down = new Set(
        Array.from({ length: count }, (_, i) => ({ i, at: random() }))
            .sort((a, b) => a.at - b.at)
            .slice(0, DOWN)
            .map(({ i }) => i),
    );
    // Most significant genes are near the threshold, and few are far below it.
    const exponents = Array.from({ length: count }, () => 1.31 + 32 * random() ** 4).sort((a, b) => b - a);
    const names = { up: [...UP_SYMBOLS], down: [...DOWN_SYMBOLS] };
    const ids = new Set<string>();
    while (ids.size < count) ids.add(`ENSG${String(100_000 + Math.floor(random() * 180_000)).padStart(11, "0")}`);
    return [
        ...LEADERS,
        ...[...ids].map((geneId, i): DeRow => {
            const sign = down.has(i) ? -1 : 1;
            const symbol = names[sign === 1 ? "up" : "down"].shift() ?? `LINC${String(100 + i * 3).padStart(5, "0")}`;
            return {
                gene_id: geneId,
                symbol,
                log2FoldChange: Number((sign * (0.6 + 2.2 * random() ** 2)).toFixed(2)),
                padj: Number((10 ** -(exponents[i] ?? 1.31)).toPrecision(3)),
            };
        }),
    ];
}

/** The 610 significant genes, 412 up and 198 down, ranked by adjusted p-value. */
export const DE_ROWS: readonly DeRow[] = deRows();

export const DE_RUN_ID = "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11";

/** The text of a `synthesis.json`, for the fields that a case states. */
export function synthesisText(synthesis: {
    readonly runId: string;
    readonly findings: readonly (Pick<RunSynthesis["findings"][number], "stepId" | "title" | "description" | "confirmation"> &
        Partial<RunSynthesis["findings"][number]>)[];
    readonly limitations: readonly string[];
}): string {
    const findings = synthesis.findings.map((finding) => ({
        verdict: "supported",
        confidence: "high",
        references: [],
        files: [],
        deliverables: [],
        ...finding,
    }));
    return JSON.stringify({ ...synthesis, findings }, null, 2);
}

export const DE_SYNTHESIS = synthesisText({
    runId: DE_RUN_ID,
    findings: [
        {
            stepId: "differential-expression",
            title: "Treatment induces an interferon response",
            description:
                "DESeq2, treated against control: 412 genes up and 198 down at FDR 0.05. ISG15, MX1, and IFIT1 rank highest, with a log2 fold change of 3.1 to 4.0. Each is a known target of type I interferon.",
            confirmation: "FDR below 0.05 (Benjamini-Hochberg), and the leading genes are known interferon targets",
            files: [`runs/${DE_RUN_ID}/differential-expression/output/de_results.csv`],
        },
    ],
    limitations: ["Three replicates for each group: the run can miss a small change.", "C3 has a low library size."],
});
