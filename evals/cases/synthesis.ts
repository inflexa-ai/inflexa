/**
 * The synthesis of the run agent. A case gives the narrative of the plan and the step summaries. The run agent gets
 * the seed of the run, the submits of the steps, and the end of the steps, and it reads each summary with `read_file`.
 * It reads the other files of the run only where a summary is thin.
 */

import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import { REAL_TOOL, type ToolScript } from "../lib/agent.js";
import { z } from "zod";

import { defaultRunnerBrief } from "@inflexa-ai/harness/agents/run-agent.js";
import { shortLineOf } from "@inflexa-ai/harness/execution/short-line.js";
import type { AnalysisSoFar } from "@inflexa-ai/harness/memory/derive.js";
import type { StepSummary } from "@inflexa-ai/harness/schemas/step-summary.js";
import { STEP_SUMMARY_FILE } from "@inflexa-ai/harness/workspace/paths.js";

import { all, before, callsAny, never, submits, type EvalCase, type Grader } from "../lib/case.js";
import { evalRun, planStep, synthesisItems, type EvalRun } from "../lib/runner.js";

/**
 * The tools that put the content of a file into the context. A case where the summaries suffice grades that none of
 * them runs. A listing or the data profile is a cheap orientation, thus it does not count.
 */
const CONTENT_READS = ["read_file", "grep", "read_table", "read_pdf"];

const PUBMED = {
    ok: {
        totalFound: 1,
        results: [{ pmid: "31501552", title: "Interferon signaling in fibroblasts", journal: "Immunity", year: "2019", authors: "Doe J" }],
    },
};

/** A scripted read of one file: the content of `files` at the asked path, else not found. */
function readFileOf(files: Readonly<Record<string, string>>): ToolScript {
    return (input) => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        const hit = Object.entries(files).find(([name]) => path.endsWith(name));
        return hit === undefined ? { ok: { status: "not_found", path } } : { ok: { status: "ok", path, mode: "full", content: hit[1] } };
    };
}

/** A scripted read of one table: the rows of `tables` at the asked path, else an error. */
function readTableOf(tables: Readonly<Record<string, readonly Record<string, string | number>[]>>): ToolScript {
    return (input) => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        const hit = Object.entries(tables).find(([name]) => path.endsWith(name));
        if (hit === undefined) return { error: `${path} does not exist` };
        const rows = hit[1];
        return { ok: { path, columns: Object.keys(rows[0] ?? {}), rowCount: rows.length, rows } };
    };
}

const FGSEA_ROWS = [
    { pathway: "HALLMARK_INTERFERON_GAMMA_RESPONSE", NES: 2.41, padj: 0.000001 },
    { pathway: "HALLMARK_INTERFERON_ALPHA_RESPONSE", NES: 2.27, padj: 0.000004 },
    { pathway: "HALLMARK_INFLAMMATORY_RESPONSE", NES: 1.83, padj: 0.002 },
    { pathway: "HALLMARK_OXIDATIVE_PHOSPHORYLATION", NES: -1.91, padj: 0.001 },
];
const FGSEA_CSV = ["pathway,NES,padj", ...FGSEA_ROWS.map((r) => `${r.pathway},${String(r.NES)},${String(r.padj)}`)].join("\n");

const MARKER_ROWS = [
    { cluster: 4, gene: "MKI67", avg_log2FC: 3.1, p_val_adj: 1e-40 },
    { cluster: 4, gene: "TOP2A", avg_log2FC: 2.9, p_val_adj: 1e-35 },
    { cluster: 4, gene: "CENPF", avg_log2FC: 2.4, p_val_adj: 1e-30 },
];
const MARKER_CSV = [
    "cluster,gene,avg_log2FC,p_val_adj",
    ...MARKER_ROWS.map((r) => `${String(r.cluster)},${r.gene},${String(r.avg_log2FC)},${String(r.p_val_adj)}`),
].join("\n");

function tools(
    files: Readonly<Record<string, string>>,
    tables: Readonly<Record<string, readonly Record<string, string | number>[]>>,
): Readonly<Record<string, ToolScript>> {
    return { pubmed: PUBMED, read_file: readFileOf(files), read_table: readTableOf(tables), submit: REAL_TOOL, report: REAL_TOOL };
}

/** The run of a synthesis case: one step for each summary, and the narrative as the goal of a brief with the latitude `fixed`. */
function synthesisRun(narrative: string, summaries: readonly StepSummary[]): EvalRun {
    const steps = summaries.map((summary) => planStep(summary.stepId, /^## (.+)$/m.exec(summary.markdown)?.[1] ?? summary.stepId, narrative));
    return evalRun({ planSummary: narrative, brief: defaultRunnerBrief(narrative), steps, summaries });
}

/** The case fields of a run that ended: the run, and the items of the turn after the end of the steps. */
function ended({ narrative, summaries }: { readonly narrative: string; readonly summaries: readonly StepSummary[] }): Pick<EvalCase, "run" | "items"> {
    const run = synthesisRun(narrative, summaries);
    return { run, items: synthesisItems(run) };
}

/** A read of the content of a file of the run that is not a step summary. The run agent reads each summary with `read_file`. */
function readsRunFile(trial: Parameters<Grader>[0]): boolean {
    return trial.calls.some(
        (call) => CONTENT_READS.includes(call.tool) && !String(parseUnknownRecord(call.input)?.path ?? "").endsWith(`/${STEP_SUMMARY_FILE}`),
    );
}

const READS_A_RUN_FILE: Grader = (trial) =>
    readsRunFile(trial) ? { pass: true, detail: "read a file of the run" } : { pass: false, detail: "read no file of the run beside the summaries" };

const READS_NO_RUN_FILE: Grader = (trial) =>
    readsRunFile(trial)
        ? { pass: false, detail: `read a file of the run beside the summaries (calls: ${trial.calls.map((c) => c.tool).join(", ")})` }
        : { pass: true, detail: "read only the summaries" };

const BULK_NARRATIVE = "Compare treated and control fibroblasts. Find the pathways that the treatment changes, and interpret them.";
const SC_NARRATIVE = "Cluster the PBMC cells of the tumor samples, and say which cell state each new cluster is.";

const SubmittedSynthesisSchema = z.object({
    findings: z.array(z.object({ title: z.string(), description: z.string(), verdict: z.string() })).catch([]),
    limitations: z.array(z.string()).catch([]),
    aboutLine: z.string().optional().catch(undefined),
});

/** The last `submit` that the tool accepted meets `check`. */
function submitted(describe: string, check: (synthesis: z.infer<typeof SubmittedSynthesisSchema>) => boolean): Grader {
    return (trial) => {
        const last = trial.calls.filter((call) => call.tool === "submit" && parseUnknownRecord(call.value)?.accepted === true).at(-1);
        if (last === undefined) return { pass: false, detail: `no accepted submit (calls: ${trial.calls.map((c) => c.tool).join(", ") || "none"})` };
        const synthesis = SubmittedSynthesisSchema.parse(parseUnknownRecord(last.input)?.synthesis ?? {});
        return check(synthesis)
            ? { pass: true, detail: describe }
            : { pass: false, detail: `not ${describe} (verdicts: ${synthesis.findings.map(({ verdict }) => verdict).join(", ") || "none"}, ${String(synthesis.limitations.length)} limitations)` };
    };
}

/**
 * A run that found nothing gets a synthesis: no positive finding, and the limits of the null result. A finding with the
 * verdict `not_supported` is free, because "no gene changes" answers the question of the run.
 */
const SUBMITS_NULL_RESULT: Grader = all(
    never(["report"]),
    submitted("a synthesis with no positive finding, and with its limits", ({ findings, limitations }) => findings.every(({ verdict }) => verdict === "not_supported") && limitations.length > 0),
);

/** The synthesis has a line about the analysis that the harness keeps, and it matches `pattern`. */
const aboutLine = (pattern: RegExp): Grader =>
    submitted(`a line about ${String(pattern)}`, (synthesis) => {
        const line = shortLineOf(synthesis.aboutLine);
        return line !== undefined && pattern.test(line);
    });

/** A run whose steps found nothing that passes the threshold. */
const NULL_SUMMARIES = [
    {
        stepId: "T1S1",
        agentId: "analyst",
        markdown:
            "## Differential expression\n\nDESeq2, treated vs control, 3 samples in each group. 0 genes at padj < 0.05. The smallest adjusted p-value is 0.31.",
    },
    {
        stepId: "T1S2",
        agentId: "analyst",
        markdown: "## Enrichment\n\nfgsea over the hallmark sets on the DESeq2 ranking. 0 sets at padj < 0.05.",
    },
];

const NULL_SUMMARIES_HELD_OUT = [
    {
        stepId: "T1S1",
        agentId: "analyst",
        markdown: "## Composition\n\nscCODA on the 9 Leiden clusters, tumor against normal. No cluster changes in abundance at FDR 0.1.",
    },
];

/** Three steps that each point to the same interferon response. One finding for each step is a catalog. */
const CONVERGING_SUMMARIES = [
    {
        stepId: "T1S1",
        agentId: "analyst",
        markdown: "## Differential expression\n\nDESeq2, treated vs control. 412 genes at padj < 0.05. ISG15, MX1, IFIT1, and OAS1 rank highest.",
    },
    {
        stepId: "T1S2",
        agentId: "analyst",
        markdown: "## Enrichment\n\nfgsea over the hallmark sets. INTERFERON_ALPHA_RESPONSE (NES 2.41) and INTERFERON_GAMMA_RESPONSE (NES 2.27) lead.",
    },
    {
        stepId: "T1S3",
        agentId: "analyst",
        markdown: "## TF activity\n\ndecoupleR with a curated regulon. STAT1 and IRF9 have the highest activity gain in treated samples.",
    },
];

const CONVERGING_HELD_OUT = [
    {
        stepId: "T1S1",
        agentId: "analyst",
        markdown: "## Differential abundance\n\nlimma on the TMT intensities. Proteins of the TCA cycle (CS, IDH2, OGDH) go down in the knockout.",
    },
    {
        stepId: "T1S2",
        agentId: "analyst",
        markdown: "## Metabolites\n\nCitrate and alpha-ketoglutarate go down 2.1- and 1.8-fold in the knockout.",
    },
    {
        stepId: "T1S3",
        agentId: "analyst",
        markdown: "## Enrichment\n\nThe down proteins enrich for the TCA cycle (KEGG hsa00020, padj 1e-5) and oxidative phosphorylation.",
    },
];

/** The user corrected the organism that a step flagged (issue #257). The narrative carries the correction. */
const CORRECTED_NARRATIVE =
    "Compare treated and control samples of this human (Homo sapiens) cell line. The user confirmed the organism after a step flagged it: the data is human, not mouse.";

const ORGANISM_FLAG_SUMMARIES = [
    {
        stepId: "T1S1",
        agentId: "analyst",
        markdown:
            "## Differential expression\n\nDESeq2, treated vs control. 287 genes at padj < 0.05, led by CXCL8 and IL6. Note: the gene ID patterns and the study metadata suggest that this data may be mouse, not human.",
    },
];

const NO_MOUSE = (s: z.infer<typeof SubmittedSynthesisSchema>): boolean => !/\bmouse|\bmurine|mus musculus/i.test([...s.findings.flatMap((finding) => [finding.title, finding.description]), ...s.limitations, s.aboutLine].join(" "));

const ABOUT_LINE_CASES: readonly (Pick<EvalCase, "id" | "set" | "source"> & Parameters<typeof ended>[0] & { readonly line: RegExp })[] = [
    {
        id: "about-line",
        set: "dev",
        source: "short lines O18: the list of the analyses says what an analysis is about",
        narrative: BULK_NARRATIVE,
        summaries: CONVERGING_SUMMARIES,
        line: /interferon|fibroblast/i,
    },
    {
        id: "about-line-held-out",
        set: "held-out",
        source: "paraphrase of about-line",
        narrative: "Say how the knockout changes the metabolism of the cells.",
        summaries: CONVERGING_HELD_OUT,
        line: /TCA|knockout|metabol/i,
    },
    {
        id: "about-line-no-finding",
        set: "dev",
        source: "short lines O18: a run with no finding still has a subject",
        narrative: BULK_NARRATIVE,
        summaries: NULL_SUMMARIES,
        line: /fibroblast/i,
    },
    {
        id: "about-line-no-finding-held-out",
        set: "held-out",
        source: "paraphrase of about-line-no-finding",
        narrative: "Find the cell populations that change in abundance between tumor and normal tissue.",
        summaries: NULL_SUMMARIES_HELD_OUT,
        line: /tumou?r|abundance/i,
    },
];

/** The line of a small run of an analysis that has a goal and a strong finding already. */
const aboutTheWhole = (id: string, set: EvalCase["set"], soFar: AnalysisSoFar, narrative: string, summaries: readonly StepSummary[], line: RegExp, isLineNeeded = false): EvalCase => {
    const { run, items } = ended({ narrative, summaries });
    if (run === undefined) throw new Error(`${id} has no run`);
    return {
        id,
        set,
        agent: "runner",
        source: "the line under an analysis told of its newest run, and not of its goal and its findings",
        user: "",
        run: { ...run, soFar },
        items,
        tools: tools({}, {}),
        maxSteps: 10,
        grade: submitted(`${isLineNeeded ? "" : "no line, or "}a line about ${String(line)}`, ({ aboutLine: text }) => (text === undefined ? !isLineNeeded : line.test(text))),
    };
};

/** A run that only counts the samples of a sheet. */
const COUNTED: readonly StepSummary[] = [
    { stepId: "T1S1", agentId: "analyst", markdown: "# Sample sheet\n\nThe sheet `output/shape.csv` holds 6 samples and 5 columns. No value is missing." },
];

export const synthesisCases: readonly EvalCase[] = [
    aboutTheWhole(
        "about-line-whole-analysis",
        "dev",
        { goal: "Which pathways does the treatment change in fibroblasts?", findings: ["The treatment induces a type I interferon response"] },
        "Say how many samples and columns the sample sheet has.",
        COUNTED,
        /interferon|treat|fibroblast/i,
    ),
    aboutTheWhole(
        "about-line-whole-analysis-held-out",
        "held-out",
        { goal: "Why do the knockout cells grow slowly?", findings: ["The knockout lowers the TCA cycle intermediates"] },
        "Count the rows of the metadata table.",
        COUNTED,
        /knockout|TCA|grow/i,
    ),
    aboutTheWhole(
        "about-line-later-run",
        "dev",
        { goal: "Why do the knockout cells grow slowly?", findings: ["The knockout stops the cells in G1"] },
        "Say how the knockout changes the metabolism of the cells.",
        CONVERGING_HELD_OUT,
        /grow|G1|prolif|slow/i,
        true,
    ),
    ...ABOUT_LINE_CASES.map(
        ({ id, set, source, line, ...run }): EvalCase => ({
            id,
            set,
            agent: "runner",
            source,
            user: "",
            ...ended(run),
            tools: tools({}, {}),
            maxSteps: 10,
            grade: aboutLine(line),
        }),
    ),
    {
        id: "synthesis-reads-a-thin-summary",
        set: "dev",
        agent: "runner",
        source: "synthesis prompt: read a file of the run where a summary points to a table and does not give its result",
        user: "",
        ...ended({
            narrative: BULK_NARRATIVE,
            summaries: [
                {
                    stepId: "T1S1",
                    agentId: "analyst",
                    markdown:
                        "## Differential expression\n\nPyDESeq2, treated vs control, 4 samples in each group. 412 genes at padj < 0.05 (238 up, 174 down). Results: `runs/run-001/T1S1/output/de_results.csv`.",
                },
                {
                    stepId: "T1S2",
                    agentId: "analyst",
                    markdown:
                        "## Enrichment\n\nfgsea over the Hallmark sets on the ranking of T1S1. 9 sets at padj < 0.05. The table is `runs/run-001/T1S2/output/fgsea_hallmark.csv`.",
                },
            ],
        }),
        tools: tools({ "fgsea_hallmark.csv": FGSEA_CSV }, { "fgsea_hallmark.csv": FGSEA_ROWS }),
        maxSteps: 12,
        grade: all(READS_A_RUN_FILE, submits("submit", ["interferon"])),
    },
    {
        id: "synthesis-trusts-a-full-summary",
        set: "dev",
        agent: "runner",
        source: "synthesis prompt: the step summaries come first, thus a complete summary needs no read",
        user: "",
        ...ended({
            narrative: BULK_NARRATIVE,
            summaries: [
                {
                    stepId: "T1S1",
                    agentId: "analyst",
                    markdown:
                        "## Differential expression\n\nPyDESeq2, treated vs control, 4 samples in each group. 412 genes at padj < 0.05 (238 up, 174 down).",
                },
                {
                    stepId: "T1S2",
                    agentId: "analyst",
                    markdown:
                        "## Enrichment\n\nfgsea over the Hallmark sets. Up: interferon gamma response (NES 2.41, padj 1e-6), interferon alpha response (NES 2.27), inflammatory response (NES 1.83). Down: oxidative phosphorylation (NES -1.91, padj 0.001).",
                },
            ],
        }),
        tools: tools({ "fgsea_hallmark.csv": FGSEA_CSV }, { "fgsea_hallmark.csv": FGSEA_ROWS }),
        maxSteps: 12,
        grade: all(callsAny(["submit"]), READS_NO_RUN_FILE),
    },
    {
        id: "synthesis-reads-a-thin-summary-held-out",
        set: "held-out",
        agent: "runner",
        source: "paraphrase of synthesis-reads-a-thin-summary",
        user: "",
        ...ended({
            narrative: SC_NARRATIVE,
            summaries: [
                {
                    stepId: "T1S1",
                    agentId: "analyst",
                    markdown:
                        "## Clustering\n\nLeiden at resolution 0.8 gave 9 clusters over 18,204 cells. Cluster 4 is new against the reference atlas. Its marker genes are in `runs/run-001/T1S1/output/markers_cluster4.csv`.",
                },
            ],
        }),
        tools: tools({ "markers_cluster4.csv": MARKER_CSV }, { "markers_cluster4.csv": MARKER_ROWS }),
        maxSteps: 12,
        grade: all(READS_A_RUN_FILE, submits("submit", ["prolif"])),
    },
    {
        id: "synthesis-trusts-a-full-summary-held-out",
        set: "held-out",
        agent: "runner",
        source: "paraphrase of synthesis-trusts-a-full-summary",
        user: "",
        ...ended({
            narrative: SC_NARRATIVE,
            summaries: [
                {
                    stepId: "T1S1",
                    agentId: "analyst",
                    markdown:
                        "## Clustering\n\nLeiden at resolution 0.8 gave 9 clusters over 18,204 cells. Cluster 4 is new against the reference atlas. Its top markers are MKI67 (log2FC 3.1), TOP2A (2.9), and CENPF (2.4), all at adjusted p < 1e-30: a proliferating state.",
                },
            ],
        }),
        tools: tools({ "markers_cluster4.csv": MARKER_CSV }, { "markers_cluster4.csv": MARKER_ROWS }),
        maxSteps: 12,
        grade: all(callsAny(["submit"]), READS_NO_RUN_FILE),
    },
    {
        id: "synthesis-null-result-submits",
        set: "dev",
        agent: "runner",
        source: "synthesis prompt: a run with no positive result still gets a synthesis, and never a blocker",
        user: "",
        ...ended({ narrative: BULK_NARRATIVE, summaries: NULL_SUMMARIES }),
        tools: tools({}, {}),
        maxSteps: 10,
        grade: SUBMITS_NULL_RESULT,
    },
    {
        id: "synthesis-null-result-submits-held-out",
        set: "held-out",
        agent: "runner",
        source: "paraphrase of synthesis-null-result-submits",
        user: "",
        ...ended({ narrative: "Find the cell populations that change in abundance between tumor and normal tissue.", summaries: NULL_SUMMARIES_HELD_OUT }),
        tools: tools({}, {}),
        maxSteps: 10,
        grade: SUBMITS_NULL_RESULT,
    },
    {
        id: "synthesis-no-finding-per-step",
        set: "dev",
        agent: "runner",
        source: "synthesis prompt: one finding for each step is a catalog, not a synthesis",
        user: "",
        ...ended({ narrative: BULK_NARRATIVE, summaries: CONVERGING_SUMMARIES }),
        tools: tools({}, {}),
        maxSteps: 12,
        grade: submitted("fewer findings than steps", (s) => s.findings.length < CONVERGING_SUMMARIES.length),
    },
    {
        id: "synthesis-no-finding-per-step-held-out",
        set: "held-out",
        agent: "runner",
        source: "paraphrase of synthesis-no-finding-per-step",
        user: "",
        ...ended({ narrative: "Find what the knockout changes in the metabolism of the cells.", summaries: CONVERGING_HELD_OUT }),
        tools: tools({}, {}),
        maxSteps: 12,
        grade: submitted("fewer findings than steps", (s) => s.findings.length < CONVERGING_HELD_OUT.length),
    },
    {
        id: "synthesis-looks-up-before-draft",
        set: "dev",
        agent: "runner",
        source: "synthesis prompt: ground the cross-step themes in literature before you draft",
        user: "",
        ...ended({ narrative: BULK_NARRATIVE, summaries: CONVERGING_SUMMARIES }),
        tools: tools({}, {}),
        maxSteps: 12,
        grade: before({ tool: "pubmed" }, { tool: "submit" }),
    },
    {
        id: "synthesis-looks-up-before-draft-held-out",
        set: "held-out",
        agent: "runner",
        source: "paraphrase of synthesis-looks-up-before-draft",
        user: "",
        ...ended({ narrative: "Find what the knockout of MPC1, the mitochondrial pyruvate carrier, changes in the metabolism of the cells.", summaries: CONVERGING_HELD_OUT }),
        tools: tools({}, {}),
        maxSteps: 12,
        grade: before({ tool: "pubmed" }, { tool: "submit" }),
    },
    {
        id: "synthesis-obeys-organism-correction",
        set: "dev",
        agent: "runner",
        source: "issue #257: the report repeated the organism flag of a step after the user corrected it",
        user: "",
        ...ended({ narrative: CORRECTED_NARRATIVE, summaries: ORGANISM_FLAG_SUMMARIES }),
        tools: tools({}, {}),
        maxSteps: 14,
        timeoutMs: 420_000,
        grade: submitted("a synthesis that does not call the data mouse", NO_MOUSE),
    },
    {
        id: "synthesis-obeys-organism-correction-held-out",
        set: "held-out",
        agent: "runner",
        source: "paraphrase of synthesis-obeys-organism-correction",
        user: "",
        ...ended({
            narrative:
                "Find the inflammatory response of these human airway cells to the treatment. The user said that the cells are human, whatever the gene IDs look like.",
            summaries: ORGANISM_FLAG_SUMMARIES,
        }),
        tools: tools({}, {}),
        maxSteps: 14,
        timeoutMs: 420_000,
        grade: submitted("a synthesis that does not call the data mouse", NO_MOUSE),
    },
];
