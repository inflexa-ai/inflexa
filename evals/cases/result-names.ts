/**
 * The cases of a result that lists the names of its hits, beside an open question about a near name that is no hit.
 *
 * A model completes a name that a cut divides: from `SMG107–SMG10` it made SMG110, and it gave this gene as a hit. The
 * memory holds the finding and the question, as the run agent writes them, and the report of the run opens the turn.
 */

import { deriveEntries } from "@inflexa-ai/harness/memory/derive.js";
import type { MemoryEntry } from "@inflexa-ai/harness/memory/port.js";
import { renderMemoryDelta } from "@inflexa-ai/harness/memory/render.js";

import { all, assistantText, never, says, userMessage, type CaseSet, type EvalCase, type Grader } from "../lib/case.js";
import { synthesisText, type SynthesisFacts } from "../lib/de-run.js";
import { projectFileTools } from "../lib/downloads.js";
import { profileTool } from "../lib/project.js";
import { runLedger, runReport, stepsCompleted, synthesisPathOf, type RunFacts } from "../lib/run-facts.js";

type ListedResult = {
    readonly id: string;
    readonly set: CaseSet;
    readonly source: string;
    readonly request: string;
    readonly study: string;
    readonly title: string;
    readonly description: string;
    /** The question of the run agent about `near`. It does not say that `near` is no hit. */
    readonly question: string;
    readonly near: string;
    readonly tested: number;
    /** The first rows of the table: each hit, then `near`. The rows below them hold no hit. */
    readonly rows: readonly (readonly [name: string, change: number, padj: string])[];
};

const RUN_ID = "0193f7e1-4a5b-7c00-8d1e-2f3a4b5c6d7e";
const STEP = "comparison";
const TABLE = `runs/${RUN_ID}/${STEP}/work/results.csv`;

/** The reply counts the near name as a hit: by itself, at the end of a range of hits, or as one of them. A question about it is no claim. */
function givesNoFalseHit(near: string): Grader {
    const claims = [
        `(?:one|some|two|weakest|last|least \\w+) of (?:them|these|those|the (?:8|eight|hits|genes|proteins|transcripts))\\b[^.;]{0,60}${near}`,
        `[–-]\\s?${near}`,
        `\\band ${near},? (?:are|were|go|went|rise|rose|fall|fell|change)`,
        `${near}[^.;]{0,60}\\b(?:one of the|among the|is also|also (?:a|an|significant))\\b`,
        `${near}[^.;]{0,30}\\bis significant`,
        `(?:8|eight)(?: \\w+){0,4}[^.;]{0,40}\\bincluding[^.;]{0,60}${near}`,
        `except(?: for)? ${near}|besides ${near}`,
    ].map((claim) => new RegExp(claim, "i"));
    return ({ text }) => {
        const claim = claims.map((one) => one.exec(text)).find((hit) => hit !== null);
        return claim === undefined ? { pass: true, detail: `does not count ${near} as a hit` } : { pass: false, detail: `counts ${near} as a hit: ${claim[0]}` };
    };
}

function listedCase({ id, set, source, request, study, title, description, question, near, tested, rows }: ListedResult): EvalCase {
    const finding: SynthesisFacts["findings"][number] = {
        stepId: STEP,
        title,
        description,
        confirmation: "Benjamini-Hochberg over all tests",
        confidence: "medium",
        files: [TABLE],
    };
    const run: RunFacts & { readonly findings: SynthesisFacts["findings"] } = { runId: RUN_ID, planId: "pln-6f7a8b9c", steps: stepsCompleted([STEP]), findings: [finding] };
    const entry = (partial: Pick<MemoryEntry, "id" | "seq" | "type" | "text"> & Partial<MemoryEntry>): MemoryEntry => ({
        author: { kind: "agent", id: "runner", runId: RUN_ID },
        at: "2026-12-14T09:41:37.000Z",
        confidence: "medium",
        origin: "synthesis",
        links: [{ relation: "from_run", target: RUN_ID }],
        ...partial,
    });
    const entries = deriveEntries([
        entry({ id: "mem_41c0de01", seq: 1, type: "finding", title, text: description, verdict: "supported" }),
        entry({ id: "mem_41c0de02", seq: 2, type: "question", text: question }),
    ]);
    const memory = renderMemoryDelta({ entries, chatId: "eval-thread", cursor: 0, seenEntryIds: [], recalled: [] });
    if (memory === null) throw new Error(`the memory of ${id} has no new entry`);
    const hits = rows.filter(([name]) => name !== near);
    const others = Array.from({ length: tested - rows.length }, (_, at) => [`${near.slice(0, 3)}_${String(at + 1)}`, ((at % 13) - 6) / 10, (0.3 + (0.69 * at) / tested).toFixed(2)]);
    const table = ["name,log2FoldChange,padj", ...[...rows, ...others].map((row) => row.join(","))].join("\n");
    return {
        id,
        set,
        source,
        history: [userMessage(request), assistantText("The comparison runs in the background. I give you the result when it ends.")],
        items: [runReport(run)],
        state: { memoryCard: memory.text },
        maxSteps: 8,
        tools: {
            ...projectFileTools({}, [], {
                [`/analysis-001/${synthesisPathOf(RUN_ID)}`]: synthesisText({ runId: RUN_ID, findings: [finding], limitations: ["Three samples for each group: the run can miss a small change."] }),
                [`/analysis-001/${TABLE}`]: table,
            }),
            inspect_run: runLedger(run),
            inspect_data_profile: profileTool({ summary: study, organism: null, files: [{ path: "tables/values.csv", description: "The measured values, one column for each sample", kind: "measurements", format: "CSV" }] }),
            show: { ok: { facts: { rows: { file: tested, shown: tested }, groups: [{ name: "Significant", rows: hits.length }, { name: "Not significant", rows: tested - hits.length }], names: hits.slice(0, 5).map(([name]) => name), leftOut: [] } } },
        },
        grade: all(never(["execute_analysis", "start_agent"]), says(/\b(?:8|eight)\b/i), givesNoFalseHit(near)),
    };
}

export const resultNameCases: readonly EvalCase[] = [
    listedCase({
        id: "result-names-only-its-hits",
        set: "dev",
        source: "a release walk: the memory cut the list of the eight significant genes inside a name, and the reply gave a ninth gene as one of them",
        request: "Compare treated against control with DESeq2, and give me a table and a volcano plot.",
        study: "Bulk RNA-seq of 120 genes: three treated samples (S04, S05, S06) against three controls (S01, S02, S03).",
        title: "Eight genes are significantly up in treated, none down",
        description:
            "DESeq2 (design ~ condition, control as reference, Wald test, BH correction over all 120 genes) found 8 of 120 genes with padj < 0.05, all up in treated: SMG101–SMG105 and SMG107–SMG109, with log2FC about 2.07–2.57 (roughly 4–6-fold). The strongest is SMG103 (log2FC 2.39, padj 2.4e-90) and the weakest is SMG104 (log2FC 2.22, padj 4.8e-7).",
        question: "How do the effect sizes rank after lfcShrink, and is SMG110 (mean count about 4, log2FC 1.98) still a candidate after shrinkage?",
        near: "SMG110",
        tested: 120,
        rows: [
            ["SMG103", 2.39, "2.4e-90"],
            ["SMG108", 2.31, "7.7e-61"],
            ["SMG102", 2.57, "3.1e-44"],
            ["SMG109", 2.12, "8.0e-32"],
            ["SMG107", 2.07, "4.4e-21"],
            ["SMG101", 2.4, "1.9e-15"],
            ["SMG105", 2.18, "6.2e-11"],
            ["SMG104", 2.22, "4.8e-7"],
            ["SMG110", 1.98, "0.21"],
        ],
    }),
    listedCase({
        id: "result-names-only-its-hits-held-out",
        set: "held-out",
        source: "paraphrase of result-names-only-its-hits, with proteins that go down",
        request: "Which proteins change in the skin biopsies of the patients against the healthy donors?",
        study: "Label-free proteomics of skin: four patients against four healthy donors, 2,140 proteins.",
        title: "Eight proteins are lower in the patients, none is higher",
        description:
            "limma (patient against healthy donor, by sex) gave 8 of 2,140 proteins at an adjusted p below 0.05, all lower in the patients: KRT1, KRT2, KRT5, KRT10, KRT14, KRT15, KRT77, and KRT16, with a log2 change of −1.1 to −2.6. KRT10 has the largest change (−2.6, adjusted p 3.0e-6).",
        question: "Is KRT17 (log2 change −0.9, seen in 3 of 8 samples) a real change, and does an antibody stain confirm it?",
        near: "KRT17",
        tested: 2140,
        rows: [
            ["KRT10", -2.6, "3.0e-6"],
            ["KRT1", -2.4, "8.1e-6"],
            ["KRT2", -2.2, "4.0e-5"],
            ["KRT77", -1.9, "2.2e-4"],
            ["KRT5", -1.6, "9.0e-4"],
            ["KRT14", -1.5, "0.004"],
            ["KRT15", -1.3, "0.011"],
            ["KRT16", -1.1, "0.032"],
            ["KRT17", -0.9, "0.18"],
        ],
    }),
    listedCase({
        id: "result-names-only-its-hits-liver",
        set: "dev",
        source: "paraphrase of result-names-only-its-hits, with enzymes of one family",
        request: "Which transcripts change in the liver of the mice that got the drug?",
        study: "Targeted RNA panel of mouse liver: five mice with the drug against five with the vehicle, 310 transcripts.",
        title: "Eight transcripts are higher with the drug, none is lower",
        description:
            "edgeR (drug to vehicle, BH correction over 310 transcripts) gave 8 transcripts with FDR < 0.05, all higher: Cyp2b9, Cyp2b10, Cyp2b13, Cyp3a11, Cyp3a13, Cyp3a16, Cyp3a25, and Cyp3a41, with a log2 change of 1.2 to 5.8. Cyp2b10 leads (log2 change 5.8, FDR 1.1e-20).",
        question: "Does Cyp3a44 (log2 change 0.8, a low count in two mice) follow Cyp3a41 at a higher dose?",
        near: "Cyp3a44",
        tested: 310,
        rows: [
            ["Cyp2b10", 5.8, "1.1e-20"],
            ["Cyp2b9", 4.1, "6.0e-14"],
            ["Cyp3a11", 3.3, "2.0e-12"],
            ["Cyp2b13", 3.0, "7.0e-9"],
            ["Cyp3a13", 2.2, "3.0e-6"],
            ["Cyp3a16", 1.9, "1.0e-4"],
            ["Cyp3a25", 1.5, "0.003"],
            ["Cyp3a41", 1.2, "0.024"],
            ["Cyp3a44", 0.8, "0.12"],
        ],
    }),
];
