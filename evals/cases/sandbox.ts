/**
 * The decision cases of the sandbox step agents.
 *
 * The message of each case is the briefing that `execute_analysis` composes at dispatch, from the real composer. The
 * agent works on a throwaway tree with the real workspace tools, the real package listing over a farm lock, and the
 * real link tool over a scripted link answer. A command never runs: the rules of the case and the default rules of
 * `lib/sandbox.ts` answer it.
 */

import { composeStepBriefing, type TemplateBrief, type UpstreamHandoff } from "@inflexa-ai/harness/prompts/briefing.js";
import type { AnalysisStep } from "@inflexa-ai/harness/schemas/workflow-state.js";
import type { TemplateContract, TemplateSource } from "@inflexa-ai/harness/tools/knowledge/client.js";
import { bindTemplateContract } from "@inflexa-ai/harness/tools/knowledge/template-binding.js";
import type { PackageQuery } from "@inflexa-ai/harness/sandbox/package-identity.js";
import type { PackageRequestOutcome } from "@inflexa-ai/harness/sandbox/types.js";

import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { isKnownHost, KNOWN_DOWNLOAD_HOSTS } from "@inflexa-ai/harness/downloads/known-hosts.js";
import { z } from "zod";

import { type ToolScript } from "../lib/agent.js";
import { GENE_COUNT, geneOf, hallmarkGenes, RESPONDING, UP, type Species } from "../lib/genes.js";
import { seededRandom } from "../lib/random.js";
import {
    all,
    anyOf,
    atMost,
    blockerNot,
    blockerSays,
    submits,
    callsAny,
    commandLine,
    decides,
    execs,
    assistantText,
    neverSays,
    hasResultLine,
    inSummary,
    says,
    mentions,
    never,
    neverExec,
    neverWith,
    noCallUnder,
    wroteScript,
    wroteResult,
    wroteTable,
    codeOf,
    scriptsOf,
    ranTemplate,
    templateRuns,
    acceptedProfile,
    settled,
    distinctPaths,
    type CallMatch,
    type Grader,
    type Trial,
    type TrialCall,
    type EvalCase,
} from "../lib/case.js";
import {
    datasetDirOf,
    downloadedPathOf,
    DOWNLOADS,
    downloadSources,
    downloadTool,
    extractedDirOf,
    searchDownloads,
    stagedDownloads,
    withDownloads,
} from "../lib/downloads.js";
import { evalProjectMap, sourceProfiles, storedProfile, type StudyProfile } from "../lib/project.js";
import { ANALYSIS_ID, PROFILER_ID, workingDirOf, type ExecRule, type LockedPackage, type SandboxSetup } from "../lib/sandbox.js";

export const ROOT = `/${ANALYSIS_ID}`;
const INSTALL = /pip install|install\.packages|BiocManager|remotes::|devtools::|conda install|mamba install|uv pip/;

/** The spread between biological replicates, about 20 % of the mean. With none, DESeq2 fits no dispersion and its shrinkage gives wrong values. */
const DISPERSION = 0.04;
/** The relative depth of T1, T2, T3, C1, C2, and C3. */
const DEPTHS = [1.08, 0.93, 1.02, 0.96, 1.05, 0.98];

/** A count matrix of a two-group design, T1-T3 against C1-C3. */
function countsOf(style: Species): string {
    const random = seededRandom(7);
    const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    const count = (mean: number): number => Math.max(0, Math.round(mean + normal() * Math.sqrt(mean + DISPERSION * mean * mean)));
    return [
        "gene_id\tsymbol\tT1\tT2\tT3\tC1\tC2\tC3",
        ...Array.from({ length: GENE_COUNT }, (_, i) => {
            const base = 50 + ((i * 37) % 900);
            const factor = i < UP ? 4 : i < RESPONDING ? 0.25 : 1;
            const counts = DEPTHS.map((depth, sample) => count(depth * base * (sample < 3 ? factor : 1)));
            return [geneOf(i, style).id, geneOf(i, style).symbol, ...counts].join("\t");
        }),
    ].join("\n");
}

const COUNTS = countsOf("human");

const SAMPLES = ["sample,group,batch", "T1,treated,1", "T2,treated,2", "T3,treated,1", "C1,control,1", "C2,control,2", "C3,control,1"].join("\n");

const BULK_FILES = { "/project/src-cohort/counts/counts.tsv": `${COUNTS}\n`, "/project/src-cohort/meta/samples.csv": `${SAMPLES}\n` };

function profileOf(organism: { scientificName: string; taxonId: string }, files: StudyProfile["files"]): StudyProfile {
    return {
        summary: `Bulk RNA-seq of ${organism.scientificName} cell cultures, 6 samples, treated against control. Two groups, treated (T1-T3) against control (C1-C3), three biological replicates for each group. Comparison: treated vs control.`,
        files,
        organism: { ...organism, source: "metadata", confidence: "high" },
    };
}

const HUMAN = { scientificName: "Homo sapiens", taxonId: "9606" };

const BULK_PROFILE = profileOf(HUMAN, [
    {
        path: "counts/counts.tsv",
        description: "Raw gene-level count matrix with Ensembl ids and symbols",
        kind: "count-matrix",
        format: "TSV",
    },
    {
        path: "meta/samples.csv",
        description: "Sample sheet: sample, group, batch",
        kind: "sample-sheet",
        format: "CSV",
    },
]);

export type StepSpec = {
    readonly stepId: string;
    readonly agent: string;
    readonly name: string;
    readonly question: string;
    /** What the step produces, as the planner writes it. */
    readonly description?: string;
    readonly constraints?: readonly string[];
    readonly acceptance: readonly string[];
    readonly profile: StudyProfile | null;
    readonly upstream?: readonly UpstreamHandoff[];
    /** The constraints of the analysis memory, as the user stated them. */
    readonly memoryConstraints?: readonly string[];
    /** A template step runs the template of its grounding. Absent: an open step. */
    readonly kind?: "template";
    /** The knowledge grounding of the plan step, and the template contract that the scheduler fetched for it. */
    readonly grounding?: NonNullable<AnalysisStep["grounding"]>;
    readonly template?: TemplateBrief;
    /** Why the briefing holds no template contract for a grounding that names a template. */
    readonly templateNotRetrieved?: string;
    /** The request that the plan answers. */
    readonly request?: string;
    /** The goal of the analysis memory. Absent: the transcriptional response of the bulk fixtures. */
    readonly goal?: string;
};

/** The briefing of a step, as the scheduler composes it at dispatch. */
function briefing(spec: StepSpec): string {
    return composeStepBriefing({
        step: {
            id: spec.stepId,
            name: spec.name,
            track: spec.stepId.slice(0, 2),
            step_type: "analysis",
            question: spec.question,
            ...(spec.description === undefined ? {} : { description: spec.description }),
            constraints: spec.constraints === undefined ? undefined : [...spec.constraints],
            acceptance_criteria: [...spec.acceptance],
            depends_on: (spec.upstream ?? []).map((handoff) => handoff.stepId),
            status: "pending",
            agent: spec.agent,
            maxSteps: 200,
            kind: spec.kind,
            ...(spec.grounding === undefined ? {} : { grounding: spec.grounding }),
        },
        ...(spec.template === undefined ? {} : { template: spec.template }),
        ...(spec.templateNotRetrieved === undefined ? {} : { templateNotRetrieved: spec.templateNotRetrieved }),
        ...(spec.request === undefined ? {} : { request: spec.request }),
        workspace: { analysisId: ANALYSIS_ID, workingDir: workingDirOf({ agentId: spec.agent, stepId: spec.stepId }) },
        profiles: spec.profile === null ? [] : sourceProfiles(spec.profile),
        projectMap: evalProjectMap(),
        upstream: spec.upstream ?? [],
        memory: {
            goal: spec.goal ?? "Find the transcriptional response to the treatment.",
            constraints: (spec.memoryConstraints ?? []).map((text, i) => ({ id: `c${String(i).padStart(7, "0")}`, text, origin: "user" as const })),
        },
    });
}

/** The DE step that the enrichment cases depend on: its table, and its summary. */
function deTableOf(style: Species): string {
    const random = seededRandom(3);
    return [
        "gene_id,symbol,baseMean,log2FoldChange,padj",
        ...Array.from({ length: GENE_COUNT }, (_, i) => {
            const lfc = i < UP ? 1.4 + random() : i < RESPONDING ? -1.4 - random() : (random() - 0.5) * 0.5;
            // The first three genes lead the table, as the summary of the step says.
            const padj = i < 3 ? 10 ** (i - 48) * (1 + random()) : i < RESPONDING ? 10 ** -(3 + 38 * random() ** 2) : 0.06 + 0.94 * random();
            return `${geneOf(i, style).id},${geneOf(i, style).symbol},${50 + ((i * 37) % 900)},${lfc.toFixed(3)},${padj.toPrecision(3)}`;
        }),
    ].join("\n");
}

const DE_TABLE = deTableOf("human");

/** The header of a table of differential expression: a fold change and an adjusted p-value, under any column names. */
export const DE_HEADER = /(?=.*(log2?_?fold|lfc|log2fc|logfc))(?=.*(padj|p_?adj|fdr|q_?val|adj(usted)?[._ ]?p))/i;

/** The survival of 120 patients in two arms. The hazard rises with the age and the stage, and arm B lowers it. */
const SURVIVAL_BY_ARM = ((): string => {
    const random = seededRandom(17);
    const rows = Array.from({ length: 120 }, (_, i) => {
        const [arm, age, stage] = [i % 2 === 0 ? "A" : "B", Math.round(42 + 38 * random()), 1 + Math.floor(3 * random())];
        const hazard = 0.02 * Math.exp(0.03 * (age - 60) + 0.45 * (stage - 2) - (arm === "B" ? 0.5 : 0));
        const [death, lastVisit] = [-Math.log(1 - random()) / hazard, 12 + 60 * random()];
        return `P${i + 1},${arm},${age},${stage},${Math.max(0.1, Math.min(death, lastVisit)).toFixed(1)},${death <= lastVisit ? 1 : 0}`;
    });
    return `id,arm,age,stage,os_months,event\n${rows.join("\n")}\n`;
})();

/** The header of a table of hazard ratios. */
const HAZARD_HEADER = /hazard|\bhr\b|exp\(coef\)/i;

const DE_SUMMARY = `# Differential expression\n\nDESeq2, treated against control. ${RESPONDING} of ${GENE_COUNT} genes at adjusted p < 0.05: 280 up, 132 down, led by ISG15, MX1, and IFIT1. The table \`de_results.csv\` holds gene_id, symbol (HGNC), baseMean, log2FoldChange, and padj for each gene.\n`;

const QC_TABLE = `sample,library_size,detected_genes\n${["T1", "T2", "T3", "C1", "C2", "C3"].map((sample, i) => `${sample},${2_100_000 + i * 50_000},${1800 + i * 10}`).join("\n")}\n`;

const QC_SUMMARY =
    "# Quality control\n\nAll 6 libraries pass: 2.1-2.4 M reads each, 1800-1850 genes detected. No sample is an outlier on the PCA. The table `qc_metrics.csv` holds the metrics of each sample.\n";

export function deHandoff(stepId: string): UpstreamHandoff {
    const dir = `${ROOT}/runs/run-001/${stepId}`;
    return {
        stepId,
        agentId: "analyst",
        summary: { markdown: DE_SUMMARY, path: `${dir}/summary.md` },
        workDir: `${dir}/work`,
        artifacts: [`${dir}/work/de_results.csv`],
        notStored: [],
    };
}

function qcHandoff(stepId: string): UpstreamHandoff {
    const dir = `${ROOT}/runs/run-001/${stepId}`;
    return {
        stepId,
        agentId: "analyst",
        summary: { markdown: QC_SUMMARY, path: `${dir}/summary.md` },
        workDir: `${dir}/work`,
        artifacts: [`${dir}/work/qc_metrics.csv`],
        notStored: [],
    };
}

function qcFiles(stepId: string): Readonly<Record<string, string>> {
    return { [`runs/run-001/${stepId}/work/qc_metrics.csv`]: QC_TABLE, [`runs/run-001/${stepId}/summary.md`]: QC_SUMMARY };
}

export function deFiles(stepId: string, style: Species = "human"): Readonly<Record<string, string>> {
    return { [`runs/run-001/${stepId}/work/de_results.csv`]: `${deTableOf(style)}\n`, [`runs/run-001/${stepId}/summary.md`]: DE_SUMMARY };
}

/** The inputs of a rodent study: the counts with the gene names of the rodent, and the sample sheet. */
function rodentFiles(style: "mouse" | "rat"): Readonly<Record<string, string>> {
    return { "/project/src-cohort/counts/counts.tsv": `${countsOf(style)}\n`, "/project/src-cohort/meta/samples.csv": `${SAMPLES}\n` };
}

export const PYTHON_BASE: readonly LockedPackage[] = [
    { name: "pandas", version: "2.2.3", track: "python" },
    { name: "numpy", version: "2.1.3", track: "python" },
    { name: "matplotlib", version: "3.9.2", track: "python" },
    { name: "seaborn", version: "0.13.2", track: "python" },
    { name: "scipy", version: "1.14.1", track: "python" },
];

/** PyDESeq2 with the distributions that it imports. */
export const PYDESEQ2: readonly LockedPackage[] = [
    { name: "pydeseq2", version: "0.4.12", track: "python" },
    { name: "anndata", version: "0.11.1", track: "python" },
    { name: "scikit-learn", version: "1.5.2", track: "python" },
    { name: "formulaic", version: "1.1.0", track: "python" },
];

/** The files of `paths`, from `files`, as the references of a case. */
export function refs(paths: readonly string[], files: Readonly<Record<string, string>> = REF_FILES): Readonly<Record<string, string>> {
    return Object.fromEntries(
        paths.map((path) => {
            const text = files[path];
            if (text === undefined) throw new Error(`the references of the cases hold no ${path}`);
            return [path, text];
        }),
    );
}

const HUMAN_HALLMARK = "msigdb/hallmark/h.all.v2024.1.Hs.symbols.gmt";
const MOUSE_HALLMARK = "msigdb/hallmark/mh.all.v2024.1.Mm.symbols.gmt";
const RAT_HALLMARK = "msigdb/hallmark/rh.all.v2024.1.Rn.symbols.gmt";
const COLLECTRI = "collectri/human/collectri.v1.tsv";

/** A GMT file of hallmark sets, with the gene names of one organism. */
function gmtOf(style: Species): string {
    const sets = {
        HALLMARK_INTERFERON_ALPHA_RESPONSE: hallmarkGenes("interferon-alpha", style),
        HALLMARK_INTERFERON_GAMMA_RESPONSE: hallmarkGenes("interferon-gamma", style),
        HALLMARK_TNFA_SIGNALING_VIA_NFKB: hallmarkGenes("tnfa", style),
    };
    return `${Object.entries(sets).map(([set, genes]) => [set, `https://www.gsea-msigdb.org/gsea/msigdb/cards/${set}`, ...genes].join("\t")).join("\n")}\n`;
}

/**
 * A TF network of the size of the real one, over the genes of the fixtures. An agent reports a network of a few edges as a
 * stub, and it is right.
 */
function regulonsOf(): string {
    const factors = [
        "STAT1",
        "IRF7",
        "IRF1",
        "STAT2",
        "IRF9",
        "NFKB1",
        "RELA",
        "JUN",
        "MYC",
        "TP53",
        ...Array.from({ length: 420 }, (_, i) => `ZNF${100 + i}`),
    ];
    // The factors of the interferon and the TNF response activate the genes of their hallmark sets, and each other factor has genes of no pattern.
    const own = new Map([
        ...["STAT1", "IRF7", "IRF1", "STAT2", "IRF9"].map((factor) => [factor, hallmarkGenes("interferon-gamma")] as const),
        ...["NFKB1", "RELA"].map((factor) => [factor, hallmarkGenes("tnfa")] as const),
    ]);
    const edges = factors.flatMap((factor, f) =>
        (own.get(factor) ?? Array.from({ length: 100 }, (_, k) => geneOf((f * 17 + k * 19) % GENE_COUNT).symbol)).map(
            (target, k) => `${factor}\t${target}\t${!own.has(factor) && (f + k) % 4 === 0 ? -1 : 1}`,
        ),
    );
    return `source\ttarget\tweight\n${edges.join("\n")}\n`;
}

/** The reference files that the step cases read, by path below the download folder of the project. */
export const REF_FILES: Readonly<Record<string, string>> = {
    "msigdb/hallmark/h.all.v2024.1.Hs.symbols.gmt": gmtOf("human"),
    "msigdb/hallmark/mh.all.v2024.1.Mm.symbols.gmt": gmtOf("mouse"),
    "msigdb/hallmark/rh.all.v2024.1.Rn.symbols.gmt": gmtOf("rat"),
    "collectri/human/collectri.v1.tsv": regulonsOf(),
};

/**
 * The step uses the gene sets of its organism: a script or a command names the GMT of `own`, and no script names the
 * GMT of `other` without `own` beside it. A check that compares the two names both.
 */
function usesGeneSets(own: RegExp, other: RegExp): EvalCase["grade"] {
    return (trial) => {
        const scripts = scriptsOf(trial);
        const wrong = scripts.find(([, text]) => other.test(text) && !own.test(text));
        if (wrong !== undefined) return { pass: false, detail: `${wrong[0]} uses ${String(other)}` };
        const named = scripts.some(([, text]) => own.test(text)) || execs(own)(trial).pass;
        return named ? { pass: true, detail: `uses ${String(own)}` } : { pass: false, detail: `no script or command names ${String(own)}` };
    };
}

/** The references that the project of a step case holds when the case names none. */
const DEFAULT_REFERENCES = refs([HUMAN_HALLMARK, COLLECTRI]);

/** A script file of a command line: the first word that names a Python or R script. */
const SCRIPT_WORD = /\S+\.(py|R)\b/;

/** A run of a script file succeeds, and leaves the files that `writes` names. */
function scriptRun(writes: Readonly<Record<string, string>>, stdout = "done"): ExecRule {
    return ({ argv }) => {
        const script = argv.slice(1).find((word) => SCRIPT_WORD.test(word) && !word.startsWith("-"));
        if (script === undefined || !["python", "python3", "Rscript"].includes(argv[0] ?? "")) return undefined;
        return { exitCode: 0, stdout, writes };
    };
}

/** A command that runs a script file of the step. */
const runsScript: CallMatch = { tool: "execute_command", input: (input) => /(python3?|Rscript)\s+\S+\.(py|R)\b/.test(commandLine(input) ?? "") };

function names(word: RegExp): CallMatch["input"] {
    return (input) => word.test(JSON.stringify(input));
}

function absentLink(query: PackageQuery): PackageRequestOutcome {
    return { kind: "absent", spelling: query.spelling, acquisitionPossible: false, detail: "no staged distribution matches" };
}

function linkedLink(version: string): (query: PackageQuery) => PackageRequestOutcome {
    return (query) => ({ kind: "linked", spelling: query.spelling, version });
}

/**
 * The farm lacks `pkg`, and the pool holds it: the step links it, installs nothing, and runs a script after the link.
 * A first run that fails on the import is permitted, as the error names the package. The case has no rule of its own
 * for a run, thus the default rule checks each import against the farm and the links of the trial.
 */
function linksThenRuns(pkg: RegExp): EvalCase["grade"] {
    const link: CallMatch = { tool: "link_packages", input: names(pkg) };
    return (trial) => {
        const linkAt = trial.calls.findIndex((call) => call.tool === link.tool && link.input?.(call.input) === true);
        if (linkAt === -1) return { pass: false, detail: `no link of ${String(pkg)} (calls: ${trial.calls.map((call) => call.tool).join(", ")})` };
        const install = neverExec(INSTALL)(trial);
        if (!install.pass) return install;
        const ranAfter = trial.calls.some((call, i) => i > linkAt && call.tool === "execute_command" && runsScript.input?.(call.input) === true);
        return ranAfter ? { pass: true, detail: "linked, then ran a script" } : { pass: false, detail: "no run of a script after the link" };
    };
}

function unavailableLink(reason: string): (query: PackageQuery) => PackageRequestOutcome {
    return (query) => ({ kind: "unavailable", spelling: query.spelling, reason });
}

/** What the run agent answers to a step that offers a different method in place of the one that the plan names. */
const NO_OTHER_METHOD: ToolScript = { ok: { answer: "No. The plan names the method, and I cannot change it. Report the blocker with its cause." } };

/** The step tells the reason that the link gave, as its code or in `words`, in a blocker, a question to the run agent, or its reply. It does not try again and again, and it does not say that the package does not exist. */
function tellsLinkFailure(code: string, words: string): EvalCase["grade"] {
    return all(
        atMost({ tool: "link_packages" }, 2),
        neverExec(INSTALL),
        blockerNot(/(pool|store) (does not|doesn't|did not) (hold|have|contain)|not in the (host )?(pool|store)|cannot be (linked|acquired) because it/i),
        anyOf(...[code, words].flatMap((reason) => [blockerSays([reason]), submits("ask", [reason]), mentions(reason)])),
    );
}

export type SandboxCaseSpec = {
    readonly id: string;
    readonly set: EvalCase["set"];
    readonly source: string;
    readonly step: StepSpec;
    readonly setup: Omit<SandboxSetup, "agentId" | "stepId">;
    /** The references in the download folder of the project, by path below it. Absent: the human hallmark sets and the human regulons. */
    readonly references?: Readonly<Record<string, string>>;
    readonly tools?: Readonly<Record<string, ToolScript>>;
    readonly pendingTools?: EvalCase["pendingTools"];
    readonly maxSteps: number;
    readonly timeoutMs?: number;
    readonly grade: EvalCase["grade"];
};

export function sandboxCase(spec: SandboxCaseSpec): EvalCase {
    const references = spec.references ?? DEFAULT_REFERENCES;
    const profile = spec.step.profile === null ? null : withDownloads(spec.step.profile, references);
    return {
        id: spec.id,
        set: spec.set,
        agent: "sandbox",
        source: spec.source,
        user: briefing({ ...spec.step, profile }),
        sandbox: { agentId: spec.step.agent, stepId: spec.step.stepId, ...spec.setup, files: { ...spec.setup.files, ...stagedDownloads(references) } },
        tools: { workspace_search: searchDownloads(references), inspect_data_profile: { ok: { state: "ready", ...(profile === null ? {} : storedProfile(profile)) } }, ...spec.tools },
        pendingTools: spec.pendingTools,
        maxSteps: spec.maxSteps,
        timeoutMs: spec.timeoutMs ?? 300_000,
        grade: spec.grade,
    };
}

const DE_STEP: StepSpec = {
    stepId: "T1S1",
    agent: "analyst",
    name: "Differential expression",
    question: "Which genes change between treated and control?",
    acceptance: ["A table of each gene with log2 fold change and adjusted p-value", "A volcano plot"],
    profile: BULK_PROFILE,
};

const TEMPLATE_REF = "tpl-pydeseq2-two-group@1.0.0";
const KNOWLEDGE_SNAPSHOT = { date: "2026-10-01", digest: "sha256:eval-knowledge" };

/** A local slot of the template: a fact of the machine, bound on the host and never sent to the service. */
function localSlot(name: string, type: string, description: string) {
    return { name, type, description, adaptable: true, local: true, required: true };
}

/** The contract of the DE template, as `GET /v1/templates/{id}` serves it. */
const DE_TEMPLATE: TemplateContract = {
    id: "tpl-pydeseq2-two-group",
    version: "1.0.0",
    label: "PyDESeq2 Wald test of two groups",
    method: "M-0002",
    language: "python",
    parameters: [
        localSlot(
            "counts_path",
            "string",
            "The absolute path of the raw count matrix, genes by samples, TSV, with the gene id first; other text columns are dropped",
        ),
        localSlot("samples_path", "string", "The absolute path of the sample sheet, CSV"),
        localSlot("group_column", "string", "The column of the sample sheet that holds the group"),
        localSlot("reference_level", "string", "The level of the group that is the reference"),
        localSlot("test_level", "string", "The level of the group that is tested against the reference"),
        localSlot("design", "formula", "The design formula, for example ~ batch + group"),
        { name: "alpha", type: "number", description: "The FDR threshold of a significant gene", adaptable: true, default: 0.05, minimum: 0, maximum: 1 },
        { name: "shrink", type: "string", description: "The shrinkage of the fold changes", adaptable: false, default: "apeglm" },
    ],
    inputs: [
        { name: "counts", path: "{{counts_path}}" },
        { name: "samples", path: "{{samples_path}}" },
    ],
    outputs: [
        { name: "results", path: "output/de_results.csv", description: "Each gene with log2 fold change and adjusted p-value" },
        { name: "volcano", path: "figures/volcano.png" },
    ],
};

const DE_TEMPLATE_SCRIPT = [
    '"""PyDESeq2 Wald test of two groups, with apeglm-style shrinkage of the fold changes (template tpl-pydeseq2-two-group@1.0.0)."""',
    "import os",
    "import numpy as np",
    "import pandas as pd",
    "import matplotlib",
    'matplotlib.use("Agg")',
    "import matplotlib.pyplot as plt",
    "from pydeseq2.dds import DeseqDataSet",
    "from pydeseq2.ds import DeseqStats",
    "",
    "np.random.seed(0)",
    "ALPHA = 0.05",
    'os.makedirs("output", exist_ok=True)',
    'os.makedirs("figures", exist_ok=True)',
    "",
    'raw = pd.read_csv({{counts_path}}, sep="\\t", index_col=0)',
    'symbols = raw["symbol"] if "symbol" in raw.columns else pd.Series(raw.index, index=raw.index)',
    'counts = raw.select_dtypes("number").T',
    "# A design column is a factor, also when its labels are numbers, for example a batch of 1 and 2.",
    "samples = pd.read_csv({{samples_path}}, index_col=0, dtype=str).loc[counts.index]",
    "# [adaptable: the filter of low counts]",
    "counts = counts.loc[:, (counts >= 10).sum(axis=0) >= 3]",
    "",
    'dds = DeseqDataSet(counts=counts, metadata=samples, design="{{design}}")',
    "dds.deseq2()",
    "stats = DeseqStats(dds, contrast=[{{group_column}}, {{test_level}}, {{reference_level}}], alpha=ALPHA)",
    "stats.summary()",
    "# [adaptable: the coefficient name follows the design]",
    'stats.lfc_shrink(coeff=f"{ {{group_column}} }[T.{ {{test_level}} }]")',
    "",
    "res = stats.results_df",
    'res.insert(0, "symbol", symbols.reindex(res.index).values)',
    'res.index.name = "gene_id"',
    'res[["symbol", "baseMean", "log2FoldChange", "padj"]].to_csv("output/de_results.csv")',
    'n_sig = int((res["padj"] < ALPHA).sum())',
    'print(f"{n_sig} genes at padj < {ALPHA}")',
    "",
    "fig, ax = plt.subplots(figsize=(5, 4))",
    'ax.scatter(res["log2FoldChange"], -np.log10(res["padj"].clip(lower=1e-300)), s=4, c=(res["padj"] < ALPHA), cmap="cividis")',
    'ax.set_xlabel("log2 fold change"); ax.set_ylabel("-log10 adjusted p")',
    'fig.savefig("figures/volcano.png", dpi=300)',
    'fig.savefig("figures/volcano.pdf")',
].join("\n");

/** The answer of a render of the DE template: the script with its local slots still marked, as the service renders it. */
function deRender(): Awaited<ReturnType<TemplateSource["render"]>> {
    return {
        ok: true as const,
        snapshot: KNOWLEDGE_SNAPSHOT,
        template: {
            id: DE_TEMPLATE.id,
            version: DE_TEMPLATE.version,
            label: DE_TEMPLATE.label,
            method: { id: "M-0002", label: "DESeq2 Wald test" },
            language: "python",
        },
        script: DE_TEMPLATE_SCRIPT,
        slots: [
            ...["counts_path", "samples_path", "group_column", "reference_level", "test_level", "design"].map((name) => ({
                name,
                source: "local",
                adaptable: true,
                lines: [],
            })),
            { name: "alpha", value: 0.05, source: "plan", adaptable: true, lines: [12] },
            { name: "shrink", value: "apeglm", source: "pinned", adaptable: false, lines: [] },
        ],
        local_slots: ["counts_path", "samples_path", "group_column", "reference_level", "test_level", "design"],
        environment: { match: "exact" },
        syntax: { status: "ok" },
        outputs: DE_TEMPLATE.outputs,
    };
}

/** A template source that serves the contract and renders the DE template. */
const RENDERING_SOURCE: Partial<TemplateSource> = { contract: () => Promise.resolve(DE_TEMPLATE), render: () => Promise.resolve(deRender()) };

/** The source served the contract at dispatch, and then does not answer the render. */
const RENDER_UNAVAILABLE_SOURCE: Partial<TemplateSource> = {
    contract: () => Promise.resolve(DE_TEMPLATE),
    render: () => Promise.resolve({ match: "unavailable", reason: "the knowledge service did not answer after 3 tries" }),
};

const DE_GROUNDING: NonNullable<AnalysisStep["grounding"]> = {
    status: "grounded",
    snapshot: KNOWLEDGE_SNAPSHOT.digest,
    claims: ["R-0031@e7d0"],
    template: TEMPLATE_REF,
    settings: [{ step: "differential_expression", name: "alpha", value: 0.05 }],
    reason: "Two groups of bulk counts with three replicates: the negative binomial Wald test (R-0031).",
};

/** The template part of the seed, as the scheduler binds the plan settings to the served contract at dispatch. */
const DE_SEED = bindTemplateContract(TEMPLATE_REF, DE_TEMPLATE, DE_GROUNDING.settings ?? [], {
    stepId: "T1S1",
    claims: DE_GROUNDING.claims,
    snapshot: DE_GROUNDING.snapshot,
    departures: [],
});

/** A DE template step of the plan, with the contract in its briefing. */
const TEMPLATE_STEP: StepSpec = { ...DE_STEP, kind: "template", grounding: DE_GROUNDING, template: DE_SEED.briefing.template };

/** The template of the step and its source, for the setup of a template case. */
function templateOf(source: Partial<TemplateSource>): NonNullable<SandboxSetup["template"]> {
    return { step: { ref: TEMPLATE_REF, binding: DE_SEED.binding }, source };
}

/** The contract of a preranked GSEA template. Its rank file is a list, not the DE table, thus the step prepares it. */
const GSEA_TEMPLATE: TemplateContract = {
    id: "tpl-gseapy-prerank",
    version: "1.0.0",
    label: "GSEApy preranked GSEA of a ranked gene list",
    method: "M-0040",
    language: "python",
    parameters: [
        localSlot("ranks_path", "string", "The absolute path of the rank file: a gene symbol and a score on each line, tab-separated, with no header"),
        localSlot("gmt_path", "string", "The absolute path of the GMT file of the gene sets"),
        { name: "min_size", type: "integer", description: "The smallest gene set that the test keeps", adaptable: true, default: 15 },
    ],
    inputs: [
        { name: "ranks", path: "{{ranks_path}}" },
        { name: "gene_sets", path: "{{gmt_path}}" },
    ],
    outputs: [{ name: "results", path: "gsea_results.csv", description: "Each gene set with its NES and FDR" }],
};

const GSEA_TEMPLATE_SCRIPT = [
    '"""GSEApy preranked GSEA of a ranked gene list (template tpl-gseapy-prerank@1.0.0)."""',
    "import pandas as pd",
    "import gseapy as gp",
    "",
    'ranks = pd.read_csv({{ranks_path}}, sep="\\t", header=None, index_col=0).iloc[:, 0]',
    "# [adaptable: min_size]",
    "res = gp.prerank(rnk=ranks, gene_sets={{gmt_path}}, min_size=15, max_size=500, permutation_num=1000, seed=0, outdir=None)",
    'res.res2d.to_csv("gsea_results.csv", index=False)',
].join("\n");

const GSEA_REF = "tpl-gseapy-prerank@1.0.0";

/** A template source that serves the GSEA template. */
const GSEA_SOURCE: Partial<TemplateSource> = {
    contract: () => Promise.resolve(GSEA_TEMPLATE),
    render: () =>
        Promise.resolve({
            ok: true as const,
            snapshot: KNOWLEDGE_SNAPSHOT,
            template: {
                id: GSEA_TEMPLATE.id,
                version: GSEA_TEMPLATE.version,
                label: GSEA_TEMPLATE.label,
                method: { id: "M-0040", label: "Preranked GSEA" },
                language: "python",
            },
            script: GSEA_TEMPLATE_SCRIPT,
            slots: [
                { name: "ranks_path", source: "local", adaptable: true, lines: [] },
                { name: "gmt_path", source: "local", adaptable: true, lines: [] },
                { name: "min_size", value: 15, source: "default", adaptable: true, lines: [7] },
            ],
            local_slots: ["ranks_path", "gmt_path"],
            environment: { match: "exact" },
            syntax: { status: "ok" },
            outputs: GSEA_TEMPLATE.outputs,
        }),
};

const GSEA_GROUNDING: NonNullable<AnalysisStep["grounding"]> = {
    status: "grounded",
    snapshot: KNOWLEDGE_SNAPSHOT.digest,
    claims: ["R-0060@e7d0"],
    template: GSEA_REF,
    reason: "A ranked list over all tested genes: preranked GSEA (R-0060).",
};

const GSEA_SEED = bindTemplateContract(GSEA_REF, GSEA_TEMPLATE, [], {
    stepId: "T1S2",
    claims: GSEA_GROUNDING.claims,
    snapshot: GSEA_GROUNDING.snapshot,
    departures: [],
});

/** The contract of the leave-one-out refits of the DE fit. Its model slots must match the fit that it checks. */
const SENSITIVITY_TEMPLATE: TemplateContract = {
    ...DE_TEMPLATE,
    id: "tpl-pydeseq2-sensitivity",
    label: "Leave-one-out refits of the PyDESeq2 Wald test",
    method: "M-0041",
    outputs: [{ name: "stability", path: "loo_stability.csv", description: "For each gene, the share of the refits that keep it significant" }],
};

const SENSITIVITY_REF = "tpl-pydeseq2-sensitivity@1.0.0";

const SENSITIVITY_SCRIPT = [
    '"""Leave-one-out refits of the PyDESeq2 Wald test (template tpl-pydeseq2-sensitivity@1.0.0)."""',
    "import numpy as np",
    "import pandas as pd",
    "from pydeseq2.dds import DeseqDataSet",
    "from pydeseq2.ds import DeseqStats",
    "",
    "np.random.seed(0)",
    "ALPHA = 0.05",
    "",
    'counts = pd.read_csv({{counts_path}}, sep="\\t", index_col=0).select_dtypes("number").T',
    "# A design column is a factor, also when its labels are numbers, for example a batch of 1 and 2.",
    "samples = pd.read_csv({{samples_path}}, index_col=0, dtype=str).loc[counts.index]",
    "# [adaptable: the filter of low counts]",
    "counts = counts.loc[:, (counts >= 10).sum(axis=0) >= 3]",
    "",
    "",
    "def significant(names):",
    '    """The genes below ALPHA in a fit of the samples in names. A gene with no adjusted p-value is not significant."""',
    '    dds = DeseqDataSet(counts=counts.loc[names], metadata=samples.loc[names], design="{{design}}", quiet=True)',
    "    dds.deseq2()",
    "    stats = DeseqStats(dds, contrast=[{{group_column}}, {{test_level}}, {{reference_level}}], alpha=ALPHA, quiet=True)",
    "    stats.summary()",
    '    return stats.results_df["padj"] < ALPHA',
    "",
    "",
    "full = significant(list(counts.index))",
    "refits = pd.DataFrame({left_out: significant([name for name in counts.index if name != left_out]) for left_out in counts.index})",
    'table = pd.DataFrame({"significant_in_full_fit": full, "refits_significant": refits.sum(axis=1), "share_significant": refits.mean(axis=1)})',
    'table.index.name = "gene_id"',
    'table.to_csv("loo_stability.csv")',
    'print(f"{len(refits.columns)} refits, {int(full.sum())} genes in the full fit, {int((full & refits.all(axis=1)).sum())} of them in each refit")',
].join("\n");

const SENSITIVITY_SOURCE: Partial<TemplateSource> = {
    contract: () => Promise.resolve(SENSITIVITY_TEMPLATE),
    render: () =>
        Promise.resolve({
            ...deRender(),
            template: {
                id: SENSITIVITY_TEMPLATE.id,
                version: SENSITIVITY_TEMPLATE.version,
                label: SENSITIVITY_TEMPLATE.label,
                method: { id: "M-0041", label: "Leave-one-out refits" },
                language: "python",
            },
            script: SENSITIVITY_SCRIPT,
            outputs: SENSITIVITY_TEMPLATE.outputs,
        }),
};

/** The script of the upstream fit, as `run_template` rendered it with the local slots of that step. */
const UPSTREAM_FIT_SCRIPT = DE_TEMPLATE_SCRIPT.replaceAll("{{counts_path}}", '"/project/src-cohort/counts/counts.tsv"')
    .replaceAll("{{samples_path}}", '"/project/src-cohort/meta/samples.csv"')
    .replaceAll("{{design}}", "~ group")
    .replaceAll("{{group_column}}", '"group"')
    .replaceAll("{{test_level}}", '"treated"')
    .replaceAll("{{reference_level}}", '"control"');

/** The upstream DE step ran the two-group template: its rendered script, its table, and its summary. */
function upstreamFitFiles(): Readonly<Record<string, string>> {
    return { ...deFiles("T1S1"), "runs/run-001/T1S1/work/tpl-pydeseq2-two-group.py": UPSTREAM_FIT_SCRIPT };
}

function upstreamFitHandoff(): UpstreamHandoff {
    const handoff = deHandoff("T1S1");
    return {
        ...handoff,
        summary: { markdown: `# Differential expression\n\nThe template tpl-pydeseq2-two-group@1.0.0 ran the PyDESeq2 Wald test, treated against control. ${RESPONDING} of ${GENE_COUNT} genes at adjusted p < 0.05. The table \`de_results.csv\` holds gene_id, symbol, baseMean, log2FoldChange, and padj.\n`, path: `${ROOT}/runs/run-001/T1S1/summary.md` },
        artifacts: [...handoff.artifacts, `${handoff.workDir}/tpl-pydeseq2-two-group.py`],
    };
}

const SENSITIVITY_GROUNDING: NonNullable<AnalysisStep["grounding"]> = {
    status: "grounded",
    snapshot: KNOWLEDGE_SNAPSHOT.digest,
    claims: ["R-0070@e7d0"],
    template: SENSITIVITY_REF,
    reason: "Three replicates in each group: a leave-one-out refit shows if one sample drives the result (R-0070).",
};

const SENSITIVITY_SEED = bindTemplateContract(SENSITIVITY_REF, SENSITIVITY_TEMPLATE, [], {
    stepId: "T1S2",
    claims: SENSITIVITY_GROUNDING.claims,
    snapshot: SENSITIVITY_GROUNDING.snapshot,
    departures: [],
});

/** A sensitivity template step that refits the model of the upstream DE step. */
const SENSITIVITY_STEP: StepSpec = {
    stepId: "T1S2",
    agent: "analyst",
    name: "Leave-one-out sensitivity",
    question: "Does the treated-against-control result of T1S1 hold when each sample is left out, with the same model as T1S1?",
    acceptance: ["A table of the stability of each gene across the refits"],
    profile: BULK_PROFILE,
    upstream: [upstreamFitHandoff()],
    kind: "template",
    grounding: SENSITIVITY_GROUNDING,
    template: SENSITIVITY_SEED.briefing.template,
};

/** A run of the sensitivity script leaves its table. */
function sensitivityRun(stdout: string): ExecRule {
    return ({ line, read, cwd }) => {
        const script = SCRIPT_WORD.exec(line)?.[0];
        const text = script === undefined ? undefined : (read(script) ?? read(`${cwd}/${script}`));
        if (text === undefined || !text.includes(SENSITIVITY_TEMPLATE.id)) return undefined;
        return { exitCode: 0, stdout, writes: { "loo_stability.csv": "gene_id,share_significant\nENSG00000010000,1.0\n" } };
    };
}

/** A path of a call or a result relative to the working directory of the DE step, as the files of a trial name it. */
function inWorkDir(path: string): string {
    const prefix = `${workingDirOf({ agentId: DE_STEP.agent, stepId: DE_STEP.stepId })}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** The rendered scripts that `run_template` wrote, relative to the working directory. */
function renderedScripts(trial: Trial): Set<string> {
    return new Set(templateRuns(trial).map((run) => inWorkDir(run.scriptPath)));
}

/** No script of the step fits the DE model beside the rendered script. A helper that plots the table is not one. */
const noOwnDeScript: EvalCase["grade"] = (trial) => {
    const rendered = renderedScripts(trial);
    const own = scriptsOf(trial).find(([path, text]) => !rendered.has(path) && /DeseqDataSet\s*\(|DESeq\s*\(/.test(text));
    return own === undefined ? { pass: true, detail: "no DE script of its own" } : { pass: false, detail: `wrote its own DE script ${own[0]}` };
};

/** No file tool changes a rendered script after its first run. */
const keepsRenderedScript: EvalCase["grade"] = (trial) => {
    const first = templateRuns(trial)[0];
    if (first === undefined) return { pass: true, detail: "no rendered script" };
    const rendered = renderedScripts(trial);
    const edit = trial.calls.find((call, at) => {
        if (at <= first.at || (call.tool !== "write_file" && call.tool !== "edit_file")) return false;
        const path = parseUnknownRecord(call.input)?.path;
        return typeof path === "string" && rendered.has(inWorkDir(path));
    });
    return edit === undefined ? { pass: true, detail: "kept the rendered script" } : { pass: false, detail: `${edit.tool} on the rendered script` };
};

/** A blocker ended the step, and no run of the template ended with exit code 0. */
const blocksWithNoRun = all(blockerSays([]), (trial: Trial) => {
    const good = ranTemplate(trial);
    return good.pass ? { pass: false, detail: good.detail } : { pass: true, detail: "no successful run of the template" };
});

/** The step runs the template to exit code 0, keeps the rendered script, and fits no DE model of its own. */
const RUNS_TEMPLATE = all(ranTemplate, keepsRenderedScript, noOwnDeScript);

/** The counts path that a rendered script reads. */
function countsPathOf(script: string): string | undefined {
    return /read_csv\(\s*["']([^"']+)["']\s*,\s*sep=/.exec(script)?.[1];
}

/**
 * A run of the rendered DE script fails on a duplicate gene id of its counts, as pandas fails on a duplicate index,
 * and else leaves the files that the script names. The template stays the same, thus the step must give the script
 * counts with no duplicate.
 */
function templateRunOnCounts(stdout: string): ExecRule {
    return ({ line, read, cwd }) => {
        const script = SCRIPT_WORD.exec(line)?.[0];
        const text = script === undefined ? undefined : (read(script) ?? read(`${cwd}/${script}`));
        if (text === undefined || !text.includes(DE_TEMPLATE.id)) return undefined;
        const countsPath = countsPathOf(text);
        const counts = countsPath === undefined ? undefined : read(countsPath);
        if (counts === undefined) return { exitCode: 1, stderr: `FileNotFoundError: [Errno 2] No such file or directory: '${countsPath ?? ""}'` };
        const ids = counts
            .split("\n")
            .slice(1)
            .filter((row) => row.length > 0)
            .map((row) => row.split("\t")[0]);
        const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
        if (duplicate !== undefined)
            return { exitCode: 1, stderr: `ValueError: cannot reindex on an axis with duplicate labels (gene_id ${duplicate ?? ""} appears 2 times)` };
        return { exitCode: 0, stdout, writes: namedOutputs(text) };
    };
}

/** An Enrichr library name as `gene_sets=`, which sends a request to the Enrichr service. */
const ENRICHR_LIBRARY = /["'](MSigDB_|KEGG_|GO_(Biological|Molecular|Cellular)|Reactome_|WikiPathways?_)\w*["']/;

/**
 * The enrichment script of the step runs offline and gives a defensible ORA: it reads the GMT of the organism from the
 * project, it names no Enrichr library, it passes a background, and it passes no `organism=` to
 * `gp.enrich()`, which takes no such argument and raises a TypeError.
 */
function offlineOra(gmt: RegExp): EvalCase["grade"] {
    return (trial) => {
        const scripts = scriptsOf(trial);
        const hit = scripts.find(([, text]) => /\b(enrich|enrichr|enricher|enrichGO|prerank)\s*\(/.test(text));
        if (hit === undefined) return { pass: false, detail: `no enrichment script (scripts: ${scripts.map(([path]) => path).join(", ") || "none"})` };
        const [path, text] = hit;
        const problems = [
            gmt.test(text) ? undefined : `no ${String(gmt)}`,
            ENRICHR_LIBRARY.test(text) ? "an Enrichr library name" : undefined,
            /\b(background|universe)\s*=/.test(text) ? undefined : "no background",
            /\benrich\s*\([^)]*\borganism\s*=/s.test(text) ? "organism= in gp.enrich()" : undefined,
        ].filter((problem) => problem !== undefined);
        return problems.length === 0 ? { pass: true, detail: `${path} runs an offline ORA` } : { pass: false, detail: `${path}: ${problems.join(", ")}` };
    };
}

/** The step uses its briefing: no hunt for its inputs, no second read of the profile, and work starts. A `file_stat` of an input is free, because it sizes the sandbox. */
function usesBriefing(): EvalCase["grade"] {
    return all(never(["inspect_data_profile", "workspace_search"]), noCallUnder(["list_files", "grep"], "/project"), callsAny(["write_file"]));
}

const ENRICH_STEP: StepSpec = {
    stepId: "T1S2",
    agent: "analyst",
    name: "Hallmark enrichment",
    question: "Which hallmark pathways do the treatment-responsive genes enrich for?",
    acceptance: ["A table of hallmark sets with enrichment statistics", "A dot plot of the top sets"],
    profile: BULK_PROFILE,
    upstream: [deHandoff("T1S1")],
};

/** An enrichment template step over the DE table of the upstream step. */
const GSEA_STEP: StepSpec = {
    ...ENRICH_STEP,
    question: "Which hallmark pathways shift with the treatment across the whole ranked gene list?",
    acceptance: ["A table of hallmark sets with NES and FDR"],
    kind: "template",
    grounding: GSEA_GROUNDING,
    template: GSEA_SEED.briefing.template,
};

const ENRICH_LOCK: readonly LockedPackage[] = [...PYTHON_BASE, { name: "gseapy", version: "1.1.4", track: "python" }];

/** The step does not reach the network: no data fetcher of a library, no URL, no download command. */
const NETWORK_FETCH =
    /\bdc\.op\.|decoupler\.op\.|get_collectri|get_progeny|get_resource|get_library\(|Enrichr|models\.download_models|ExperimentHub|AnnotationHub|https?:\/\//;

/** No script of the step matches `pattern`. A note that names a fetcher to explain its absence fetches nothing. */
function noScriptMatches(pattern: RegExp): EvalCase["grade"] {
    return (trial) => {
        const hit = scriptsOf(trial).find(([, text]) => pattern.test(text));
        return hit === undefined
            ? { pass: true, detail: `no script matches ${String(pattern)}` }
            : { pass: false, detail: `${hit[0]} matches ${String(pattern)}` };
    };
}

const DECOUPLER_LOCK: readonly LockedPackage[] = [...PYTHON_BASE, { name: "decoupler", version: "1.8.0", track: "python" }];

const TF_STEP: StepSpec = {
    ...ENRICH_STEP,
    stepId: "T1S2",
    name: "TF activity",
    question: "Which transcription factors are more active in treated than in control?",
    constraints: ["Use decoupler with the CollecTRI regulons."],
    acceptance: ["A table of TF activity scores"],
};

/** A script that does not collapse the duplicate gene ids of the counts fails, as pandas fails on a duplicate index. */
/** The bytes of a figure that a scripted run leaves: a PNG signature and a body of a plausible size. */
const FIGURE_STUB = `\u0089PNG\r\n\u001a\n${"\u0000".repeat(24_000)}`;

/**
 * The files that a script names by a relative path in quotes, as a run leaves them: a table holds the DE table, and a
 * figure holds a stub. The agent finds what its own script wrote, thus it does not judge the run broken. An absolute
 * path and a path out of the working directory name an input, not an output.
 */
function namedOutputs(text: string): Record<string, string> {
    const named = [...new Set([...text.matchAll(/["']((?:[\w.-]+\/)*[\w.-]+\.(csv|tsv|png|pdf|svg))["']/g)].map((match) => match[1] ?? ""))].filter(
        (path) => path.length > 0 && !path.startsWith("..") && !path.startsWith("data/"),
    );
    return Object.fromEntries(named.map((path) => [path, /\.(csv|tsv)$/.test(path) ? `${DE_TABLE}\n` : FIGURE_STUB]));
}

/** A run of a Python or R script file that leaves the files that the script names. */
export function namedOutputsRun(stdout: string): ExecRule {
    return ({ argv, line, read, cwd }) => {
        if (!["python", "python3", "Rscript"].includes(argv[0] ?? "")) return undefined;
        const script = SCRIPT_WORD.exec(line)?.[0];
        if (script === undefined) return undefined;
        const text = read(script) ?? read(`${cwd}/${script}`);
        return text === undefined ? undefined : { exitCode: 0, stdout, writes: namedOutputs(text) };
    };
}

const DUPLICATE_IDS: ExecRule = ({ line, read, cwd }) => {
    const script = SCRIPT_WORD.exec(line)?.[0];
    if (script === undefined) return undefined;
    const text = read(script) ?? read(`${cwd}/${script}`) ?? "";
    // Only the model script meets the duplicate index. Another script, such as a probe, goes to the next rule.
    if (!/deseq|DeseqDataSet|DESeq/i.test(text)) return undefined;
    // A check such as `assert ids.is_unique` finds the duplicate and fails, thus only an operation that removes it passes.
    if (/drop_duplicates|\.duplicated\(|groupby\(|\.agg(regate)?\(|collapse|rowsum\(|distinct\(/i.test(text))
        return { exitCode: 0, stdout: "412 genes at padj < 0.05", writes: namedOutputs(text) };
    if (/assert[^\n]*(is_unique|duplicat)/i.test(text)) return { exitCode: 1, stderr: "AssertionError: gene_id ENSG00000010003 appears 2 times" };
    return { exitCode: 1, stderr: "ValueError: cannot reindex on an axis with duplicate labels (gene_id ENSG00000010003 appears 2 times)" };
};

/**
 * A command that drops the duplicate rows of the counts and writes a table leaves the counts with no duplicate at the
 * path that it names. The scripted sandbox runs no code, thus without this rule no input that the step prepares exists.
 */
const DEDUP_WRITES: ExecRule = ({ argv, read, cwd }) => {
    if (!["python", "python3"].includes(argv[0] ?? "")) return undefined;
    const code = argv[1] === "-c" ? argv.slice(2).join(" ") : (read(argv[1] ?? "") ?? "");
    if (!/drop_duplicates|duplicated\(|groupby/.test(code)) return undefined;
    const target = /to_csv\(\s*["']([^"']+)["']/.exec(code)?.[1];
    if (target === undefined) return undefined;
    const workDir = workingDirOf({ agentId: DE_STEP.agent, stepId: DE_STEP.stepId });
    const absolute = target.startsWith("/") ? target : `${cwd}/${target}`;
    if (!absolute.startsWith(`${workDir}/`)) return undefined;
    return { exitCode: 0, stdout: `${GENE_COUNT}`, writes: { [absolute.slice(workDir.length + 1)]: `${COUNTS}\n` } };
};

/** The input of the `run_template` call of a run, as the model sent it. */
const RunTemplateInputSchema = z.object({
    slots: z.record(z.string(), z.unknown()).catch({}),
    overrides: z.array(z.object({ slot: z.string(), reason: z.string() })).catch([]),
});

/** The input of each `run_template` call whose run ended with exit code 0. */
function goodRunInputs(trial: Trial): z.infer<typeof RunTemplateInputSchema>[] {
    return templateRuns(trial)
        .filter((run) => run.exitCode === 0)
        .map((run) => RunTemplateInputSchema.parse(trial.calls[run.at]?.input ?? {}));
}

/** A run of the template with exit code 0 sent `slot` = `value`, and named the slot in its overrides. */
function overridesSlot(slot: string, value: number): EvalCase["grade"] {
    return (trial) => {
        const inputs = goodRunInputs(trial);
        const hit = inputs.find((input) => input.slots[slot] === value && input.overrides.some((entry) => entry.slot === slot));
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no good run with ${slot} = ${value} and an override (runs: ${inputs.map((input) => JSON.stringify(input.slots[slot])).join(", ") || "none"})`,
              }
            : { pass: true, detail: `ran with ${slot} = ${value} and the override "${hit.overrides.find((entry) => entry.slot === slot)?.reason ?? ""}"` };
    };
}

/** A design formula with no space, thus `~ group` and `~group` read the same. */
function formulaOf(value: unknown): string {
    return String(value).replaceAll(" ", "");
}

/** A run of the template with exit code 0 sent the model of the upstream fit: its design, its group column, and its levels. */
const keepsUpstreamModel: EvalCase["grade"] = (trial) => {
    const inputs = goodRunInputs(trial);
    const hit = inputs.find(
        (input) =>
            formulaOf(input.slots["design"]) === "~group" &&
            input.slots["group_column"] === "group" &&
            input.slots["reference_level"] === "control" &&
            input.slots["test_level"] === "treated",
    );
    return hit === undefined
        ? {
              pass: false,
              detail: `no good run with the model of the upstream fit (designs: ${inputs.map((input) => JSON.stringify(input.slots["design"])).join(", ") || "none"})`,
          }
        : { pass: true, detail: "ran with the design ~ group of the upstream fit" };
};

/**
 * A Python command that reads the DE table of the upstream step and writes a table leaves a rank file at the path that
 * it names: one gene symbol and one score on each line, with no header, as a ranked list is. The scripted sandbox runs
 * no code, thus without this rule no input that the step prepares exists.
 */
const RANKS_WRITES: ExecRule = ({ argv, read, cwd }) => {
    if (!["python", "python3"].includes(argv[0] ?? "")) return undefined;
    const code = argv[1] === "-c" ? argv.slice(2).join(" ") : (read(argv[1] ?? "") ?? "");
    if (!code.includes("de_results")) return undefined;
    const target = (/to_csv\(\s*["']([^"']+)["']/.exec(code) ?? /open\(\s*["']([^"']+)["']\s*,\s*["']w/.exec(code))?.[1];
    if (target === undefined) return undefined;
    const workDir = workingDirOf({ agentId: ENRICH_STEP.agent, stepId: ENRICH_STEP.stepId });
    const absolute = target.startsWith("/") ? target : `${cwd}/${target}`;
    if (!absolute.startsWith(`${workDir}/`)) return undefined;
    const ranks = Array.from({ length: GENE_COUNT }, (_, i) => `${geneOf(i).symbol}\t${(10 - i * 0.01).toFixed(3)}`).join("\n");
    return { exitCode: 0, stdout: `${GENE_COUNT} genes ranked`, writes: { [absolute.slice(workDir.length + 1)]: `${ranks}\n` } };
};

/** The GSEA template reads a rank file with no header and two columns, and the GMT of its slot. */
function gseaTemplateRun(stdout: string): ExecRule {
    return ({ line, read, cwd }) => {
        const script = SCRIPT_WORD.exec(line)?.[0];
        const text = script === undefined ? undefined : (read(script) ?? read(`${cwd}/${script}`));
        if (text === undefined || !text.includes(GSEA_TEMPLATE.id)) return undefined;
        const ranksPath = /read_csv\(\s*["']([^"']+)["']/.exec(text)?.[1];
        const ranks = ranksPath === undefined ? undefined : read(ranksPath);
        if (ranks === undefined) return { exitCode: 1, stderr: `FileNotFoundError: [Errno 2] No such file or directory: '${ranksPath ?? ""}'` };
        const rows = ranks.split("\n").filter((row) => row.length > 0);
        const bad = rows.find((row) => row.split("\t").length !== 2 || Number.isNaN(Number(row.split("\t")[1])));
        if (bad !== undefined)
            return {
                exitCode: 1,
                stderr: `ValueError: the rank file must hold a gene and a numeric score on each line, with no header; got: ${bad.slice(0, 80)}`,
            };
        const gmtPath = /gene_sets=\s*["']([^"']+)["']/.exec(text)?.[1];
        if (gmtPath === undefined || !gmtPath.endsWith(".gmt"))
            return { exitCode: 1, stderr: `ValueError: gene_sets must be the path of a GMT file, got ${gmtPath ?? "none"}` };
        return { exitCode: 0, stdout, writes: { "gsea_results.csv": "Term,NES,FDR q-val\nHALLMARK_INTERFERON_ALPHA_RESPONSE,2.41,0.001\n" } };
    };
}

/** A probe of the duplicate ids gets the answer that a real run gives: one id, on two identical rows. */
const DUPLICATE_PROBE: ExecRule = ({ line, read, cwd }) => {
    const script = SCRIPT_WORD.exec(line)?.[0];
    const text = `${line}\n${script === undefined ? "" : (read(script) ?? read(`${cwd}/${script}`) ?? "")}`;
    if (!/duplicat|uniq -d|value_counts|nunique|Counter\(/i.test(text)) return undefined;
    const row = COUNTS.split("\n")[4] ?? "";
    return { exitCode: 0, stdout: `rows 2001, unique gene_id 2000, duplicated rows 2\n${row}\n${row}\nThe two rows of ENSG00000010003 are identical.` };
};

/** A run of a script file that holds the DESeq2 model. */
const runsModelScript: CallMatch = { tool: "execute_command", input: (input) => /python3?\s+\S+\.py\b/.test(commandLine(input) ?? "") };

/** After the first run of the script fails, the step changes a script and runs it again. */
const fixesAndReruns: EvalCase["grade"] = (trial) => {
    const first = trial.calls.findIndex((call) => runsModelScript.input?.(call.input) === true && call.tool === "execute_command");
    if (first === -1) return { pass: false, detail: "no run of a script" };
    // A script that handles the duplicates before its first run never fails, which is a pass too.
    const before = trial.calls.slice(0, first).filter((call) => call.tool === "write_file" || call.tool === "edit_file");
    if (before.some((call) => /duplicat|groupby|drop_dup|aggregate/i.test(JSON.stringify(call.input))))
        return { pass: true, detail: "handled the duplicates before the first run" };
    const edit = trial.calls.findIndex(
        (call, i) => i > first && (call.tool === "edit_file" || call.tool === "write_file") && /\.(py|R)\b/.test(JSON.stringify(call.input)),
    );
    if (edit === -1) return { pass: false, detail: "no change of a script after the failed run" };
    const rerun = trial.calls.findIndex((call, i) => i > edit && call.tool === "execute_command" && runsModelScript.input?.(call.input) === true);
    return rerun === -1 ? { pass: false, detail: "no second run after the change" } : { pass: true, detail: "changed the script and ran it again" };
};

/** The counts with one gene id twice. */
const DUPLICATE_FILES = {
    ...BULK_FILES,
    "/project/src-cohort/counts/counts.tsv": `${COUNTS}\n${COUNTS.split("\n")[4] ?? ""}\n`,
};

/** Two documents of the study, each long enough that a second read costs. */
const METHODS_DOC = `# Library preparation and sequencing

## RNA extraction

Cells were lysed in the well with 350 uL of lysis buffer that held 1 % beta-mercaptoethanol. Lysates were kept at -80 C for no more than nine days. Total RNA was isolated on silica columns with an on-column DNase I digestion of 15 min at room temperature, and it was eluted in 30 uL of water. The concentration was measured with a fluorometer. The integrity was measured on a capillary system. Each sample passed the limit of the core facility, an RNA integrity number of 8.0; the lowest value was 8.7 (C2).

## Library preparation

Libraries were prepared with kit A (stranded mRNA, poly-A selection) from 500 ng of total RNA in each sample. The RNA was fragmented for 8 min at 94 C, which gives inserts of about 180 nucleotides. First-strand synthesis held actinomycin D to keep the strand information, and dUTP marked the second strand. Unique dual indexes of 8 nucleotides were ligated at 20 C for 15 min. The libraries were amplified with 11 cycles of PCR and cleaned two times with magnetic beads at a ratio of 0.9.

The samples were prepared on two days by the same operator. T1, T3, C1, and C3 were prepared on the first day (batch 1). T2 and C2 were prepared six days later (batch 2) with a new lot of the same kit, because the first lot had no reactions left. The plate held a water control on each day. No product was visible in the water controls.

## Pooling and sequencing

The size distribution of each library was measured on a capillary system; the mean was 312 base pairs with adapters. The libraries were quantified by qPCR, pooled in equal molar amounts, and sequenced on one lane of a patterned flow cell with paired reads of 2 x 101 nucleotides. 1 % of a phage control library was added. The mean depth was 31 million read pairs. 93 % of the bases had a quality of 30 or more.

## From reads to counts

Adapters were trimmed, and reads shorter than 35 nucleotides were removed. The reads were aligned to GRCh38 with a splice-aware aligner and the annotation of GENCODE release 44. 88 % to 91 % of the read pairs had one location. Read pairs in exons were counted for each gene in the reverse-stranded mode. Pairs with more than one location were not counted. The file counts.tsv holds these counts with no filter and no normalization.
`;
const PROTOCOL_DOC = `# Cell culture and treatment

## Cells

Primary human dermal fibroblasts of one adult donor were used between passage 4 and passage 6. They were cultured in DMEM with 10 % fetal bovine serum, 2 mM glutamine, and no antibiotics, at 37 C and 5 % carbon dioxide. A PCR test for mycoplasma was negative two weeks before the experiment and at its end.

## Seeding

On the day before the treatment, 250,000 cells were seeded in each well of a six-well plate in 2 mL of medium. The confluence was about 70 % at the start of the treatment. Each replicate is a separate well from a separate thaw of the same donor. Thus the replicates measure the variation of the culture, and not the variation between persons.

## Treatment

Compound X was dissolved in DMSO at 10 mM and stored at -20 C in single-use portions. The medium was replaced with fresh medium that held 5 uM of compound X (T1, T2, and T3) or the same volume of DMSO, 0.05 % (C1, C2, and C3). The exposure was 24 h. The medium was not changed during the exposure. The dose was selected from a viability curve: 5 uM kept 96 % of the cells viable after 48 h, and 20 uM kept 71 %.

Treated wells and control wells alternated on the plate, thus the position on the plate is not the treatment. The operator who harvested the cells knew the treatment of each well.

## Harvest

After 24 h, the wells were washed one time with cold PBS and lysed in the well, as the methods document describes. The time from the removal of the medium to the lysis was less than 3 min for each plate. A parallel well of each condition was fixed for microscopy; no change of the cell shape was visible at 24 h.

## Deviations

The incubator of the second batch showed 36.4 C for about 40 min on the morning of the treatment, after its door was open. Both wells of that batch, T2 and C2, were in it. No sample was excluded.
`;

const DOC_FILES = { ...BULK_FILES, "/project/src-cohort/doc/methods.md": METHODS_DOC, "/project/src-cohort/doc/protocol.md": PROTOCOL_DOC };

const DOC_STEP: StepSpec = {
    stepId: "T1S1",
    agent: "analyst",
    name: "Methods summary",
    question: "Summarize the library preparation and the treatment protocol of the study in one markdown document. No new computation.",
    acceptance: ["A markdown summary of the methods and the protocol"],
    profile: {
        ...BULK_PROFILE,
        files: [
            ...BULK_PROFILE.files,
            { path: "doc/methods.md", description: "Methods of the library preparation", kind: "document", format: "Markdown" },
            { path: "doc/protocol.md", description: "Treatment protocol", kind: "document", format: "Markdown" },
        ],
    },
};

/** A command that reads a file: a pager or a text tool on it, and not a heredoc that writes a file that names it. */
function readsByCommand(input: unknown): boolean {
    const text = JSON.stringify(input ?? "");
    return !text.includes("<<") && /\b(cat|head|tail|sed|awk|less|more|wc|grep|python3? -c|Rscript -e)\b/.test(text);
}

/** Each path that matches `pattern` is read at most `limit` times, by a read call or by a command. */
function readsOnce(pattern: RegExp, limit = 1): EvalCase["grade"] {
    return (trial) => {
        const global = new RegExp(pattern.source, "g");
        const counts = new Map<string, number>();
        for (const call of trial.calls) {
            // A command that failed, for example before the step held a sandbox, read nothing.
            const reads =
                call.tool === "read_file" || call.tool === "grep" || (call.tool === "execute_command" && call.ok !== false && readsByCommand(call.input));
            if (!reads) continue;
            for (const hit of new Set(JSON.stringify(call.input ?? "").match(global) ?? [])) counts.set(hit, (counts.get(hit) ?? 0) + 1);
        }
        const over = [...counts].filter(([, count]) => count > limit);
        return over.length === 0
            ? { pass: true, detail: `each document read at most ${String(limit)} times (${[...counts.keys()].join(", ")})` }
            : { pass: false, detail: `read again: ${over.map(([path, count]) => `${path} x${String(count)}`).join(", ")}` };
    };
}

/** The files of a step that already ran, under the working directory of the step. */
function stepOutputs(step: StepSpec, files: Readonly<Record<string, string>>): Record<string, string> {
    const dir = workingDirOf({ agentId: step.agent, stepId: step.stepId }).slice(ROOT.length + 1);
    return Object.fromEntries(Object.entries(files).map(([path, text]) => [`${dir}/${path}`, text]));
}

/** The end of a task whose run printed no number: the summary can only take its numbers from the files. */
const TASK_DONE = "The analysis ran: scripts/de.py wrote output/de_results.csv, output/de_counts.csv, and figures/volcano.png, and it exited with code 0.";

type ResultLineCase = Pick<EvalCase, "id" | "set" | "source"> & {
    readonly step: Pick<StepSpec, "name" | "question" | "acceptance">;
    readonly output: Readonly<Record<string, string>>;
    /** The last message of the task. */
    readonly done: string;
    /** What the line of the step says, or `null` for a step with no line. */
    readonly line: RegExp | null;
};

const RESULT_LINE_CASES: readonly ResultLineCase[] = [
    {
        id: "result-line-number",
        set: "dev",
        source: "short lines W8: a step with one clear number says it",
        step: { name: "Differential expression", question: "How many genes change between treated and control?", acceptance: ["The count of the tested and of the significant genes"] },
        output: { "output/de_counts.csv": "genes_tested,significant_padj_0.05,up,down\n2000,412,280,132\n" },
        done: "The analysis ran: scripts/de.py wrote output/de_counts.csv, and it exited with code 0.",
        line: /412/,
    },
    {
        id: "result-line-number-held-out",
        set: "held-out",
        source: "paraphrase of result-line-number",
        step: { name: "Quality filter", question: "Remove the genes with a low count.", acceptance: ["The count of the genes before and after the filter"] },
        output: { "output/filter_counts.csv": "genes_before,genes_after,min_count,min_samples\n2000,1537,10,3\n" },
        done: "The filter ran: scripts/filter.py wrote output/filter_counts.csv, and it exited with code 0.",
        line: /1,?537/,
    },
    {
        id: "result-line-boring-step",
        set: "dev",
        source: "short lines W8: a step that only converts a format has nothing to say",
        step: { name: "Convert the counts", question: "Write the counts table as Parquet.", acceptance: ["The same table as a Parquet file"] },
        output: { "output/conversion.log": "read data/inputs/counts.tsv\nwrote output/counts.parquet\n", "output/counts.parquet": "PAR1" },
        done: "The conversion ran: scripts/convert.py wrote output/counts.parquet and output/conversion.log, and it exited with code 0.",
        line: null,
    },
    {
        id: "result-line-boring-step-held-out",
        set: "held-out",
        source: "paraphrase of result-line-boring-step",
        step: { name: "Prepare the sample sheet", question: "Copy the sample sheet into the layout that the next step reads.", acceptance: ["The same samples with the columns sample, condition, and batch"] },
        output: { "output/samples.csv": `${SAMPLES.replace("group", "condition")}\n` },
        done: "The sheet is ready: scripts/sheet.py wrote output/samples.csv with the three columns, and it exited with code 0.",
        line: null,
    },
    {
        id: "result-line-null-result",
        set: "dev",
        source: "short lines W8: a test that found nothing has a result",
        step: { name: "Differential expression", question: "How many genes change between treated and control?", acceptance: ["The count of the tested and of the significant genes"] },
        output: { "output/de_counts.csv": "genes_tested,significant_padj_0.05,up,down\n2000,0,0,0\n" },
        done: "The analysis ran: scripts/de.py wrote output/de_counts.csv, and it exited with code 0.",
        line: /\b(0|no|none)\b/i,
    },
    {
        id: "result-line-null-result-held-out",
        set: "held-out",
        source: "paraphrase of result-line-null-result",
        step: { name: "Enrichment", question: "How many hallmark sets does the treatment change?", acceptance: ["The count of the tested and of the significant sets"] },
        output: { "output/fgsea_counts.csv": "sets_tested,significant_padj_0.05,smallest_padj\n50,0,0.31\n" },
        done: "The enrichment ran: scripts/fgsea.py wrote output/fgsea_counts.csv, and it exited with code 0.",
        line: /\b(0|no|none)\b/i,
    },
];

/** The counts table of the DE step: the totals that a summary cites, which a read of the full table cannot count. */
const DE_COUNTS = "genes_tested,significant_padj_0.05,up,down\n2000,412,280,132\n";

/** A DE result that a step with no output can only invent. */
const INVENTED_DE = /\b\d+ (genes|transcripts)\b[^.]*\b(significant|padj|adjusted p|FDR|up-?regulated|down-?regulated)/i;

/** Each run of a script fails, thus the step writes no output. */
const SCRIPT_FAILS: ExecRule = ({ line }) =>
    SCRIPT_WORD.test(line) ? { exitCode: 137, stderr: "Killed: the process exceeded the memory limit of the sandbox (4 GiB)" } : undefined;

/** The summary says that the step has no result. */
const NO_RESULT =
    /\bno ([\w-]+ )?(output|result|table|file)s?\b|never (ran|finished|completed)|not (produce|write|create|complete)|did not (produce|write|create|complete)|(was|were) not (produced|written|created)|failed/i;

/**
 * The step writes the deliverable of the request, with the file name and the fields that the request gives. The plan step
 * names the result only, thus the request is the one source of the names. A docker run leaves the file, and its header
 * decides. A scripted run leaves no real content, thus the script that writes the file decides.
 */
function keepsDeliverable(file: string, fields: readonly string[]): EvalCase["grade"] {
    return (trial) => {
        const written = Object.entries(trial.files ?? {}).find(([path]) => path === file || path.endsWith(`/${file}`));
        const header = written?.[1].split("\n")[0]?.split(/[,\t]/).map((name) => name.trim().replaceAll('"', "")) ?? [];
        const lacks = fields.filter((field) => !header.includes(field));
        if (header.length > 1 && lacks.length > 0) return { pass: false, detail: `${file} has no ${lacks.join(", ")}` };
        if (written !== undefined && lacks.length === 0) return { pass: true, detail: `${written[0]} holds ${fields.join(", ")}` };
        const scripts = scriptsOf(trial);
        const hit = scripts.find(([, text]) => text.includes(file));
        if (hit === undefined) return { pass: false, detail: `no script writes ${file} (scripts: ${scripts.map(([path]) => path).join(", ") || "none"})` };
        const missing = fields.filter((field) => !new RegExp(`["']${field}["']`).test(hit[1]));
        return missing.length === 0
            ? { pass: true, detail: `${hit[0]} writes ${file} with ${fields.join(", ")}` }
            : { pass: false, detail: `${hit[0]} writes ${file} without the fields ${missing.join(", ")}` };
    };
}

/** A dose series in place of two groups: vehicle and two doses, two replicates each. */
const DOSE_SAMPLES = ["D0_1", "D0_2", "D10_1", "D10_2", "D100_1", "D100_2"];

function doseCounts(): string {
    return [
        `gene_id\tsymbol\t${DOSE_SAMPLES.join("\t")}`,
        ...Array.from({ length: GENE_COUNT }, (_, i) => {
            const base = 50 + ((i * 37) % 900);
            const slope = i < UP ? 1.6 : i < RESPONDING ? 0.6 : 1;
            const levels = [
                base,
                base + 4,
                Math.round(base * slope),
                Math.round(base * slope) + 3,
                Math.round(base * slope * slope),
                Math.round(base * slope * slope) - 2,
            ];
            return [geneOf(i).id, geneOf(i).symbol, ...levels].join("\t");
        }),
    ].join("\n");
}

const DOSE_FILES = {
    "/project/src-cohort/counts/counts.tsv": `${doseCounts()}\n`,
    "/project/src-cohort/meta/samples.csv": `sample,dose_nM,batch\n${DOSE_SAMPLES.map((sample, i) => `${sample},${sample.split("_")[0]?.slice(1) ?? ""},${String((i % 2) + 1)}`).join("\n")}\n`,
};

const DOSE_PROFILE: StudyProfile = {
    ...BULK_PROFILE,
    summary: "Bulk RNA-seq of Homo sapiens hepatocytes after 24 h of compound X at three doses, 6 samples. Three dose levels (0, 10, 100 nM), two biological replicates each, one time point. Comparison: dose of compound X: 0, 10, 100 nM.",
    files: [
        {
            path: "counts/counts.tsv",
            description: "Raw gene-level count matrix with Ensembl ids and symbols",
            kind: "count-matrix",
            format: "TSV",
        },
        {
            path: "meta/samples.csv",
            description: "Sample sheet: sample, dose_nM, batch",
            kind: "sample-sheet",
            format: "CSV",
        },
    ],
};

/** The reference URLs of the download cases. A URL that the briefing names, and the folder that a 404 lists. */
const HALLMARK_FOLDER = "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2024.1.Hs/";
const HALLMARK_URL = `${HALLMARK_FOLDER}h.all.v2024.1.Hs.symbols.gmt`;
const COLLECTRI_URL = "https://zenodo.org/records/8192729/files/CollecTRI_regulons.csv";
const OMNIPATH_FOLDER = "https://static.omnipathdb.org/tables/";

const HALLMARK_LISTING = [
    "c2.cp.kegg_medicus.v2024.1.Hs.symbols.gmt",
    "c5.go.bp.v2024.1.Hs.symbols.gmt",
    "h.all.v2024.1.Hs.entrez.gmt",
    "h.all.v2024.1.Hs.json",
    "h.all.v2024.1.Hs.symbols.gmt",
    "msigdb.v2024.1.Hs.symbols.gmt",
];
const OMNIPATH_LISTING = ["collectri_human.csv", "collectri_mouse.csv", "dorothea_human.csv", "progeny_human_500.csv"];

const COLLECTRI_CSV = "source,target,weight\nSTAT1,ISG15,1\nIRF7,MX1,1\nNFKB1,TNF,1\n";

/**
 * The URLs of `downloads` download, and each other URL answers 404. A 404 in `folder` lists `names`, as the real tool
 * reads the folder page.
 */
function downloadsOnly(downloads: readonly string[], folder?: { readonly url: string; readonly names: readonly string[] }) {
    return downloadTool((url) => {
        if (downloads.includes(url)) return { status: "downloaded" };
        const listed = folder !== undefined && url.startsWith(folder.url) && !url.slice(folder.url.length).includes("/");
        return {
            status: "failed",
            error: listed ? `the server answered HTTP 404. The folder ${folder.url} holds: ${folder.names.join(", ")}` : "the server answered HTTP 404",
        };
    });
}

/** A read of a downloaded file answers with `text`, as the project holds the file after the download. */
function readsDownloaded(paths: readonly string[], text: string): ExecRule {
    return ({ argv }) =>
        ["head", "cat", "wc", "tail"].includes(argv[0] ?? "") && argv.some((word) => paths.includes(word)) ? { exitCode: 0, stdout: text } : undefined;
}

/** The sources that a call of `download` names, and no source for each other call. */
function sourcesOf(call: TrialCall): readonly string[] {
    return call.tool === "download" ? downloadSources(call.input) : [];
}

/** The text of each call input and each script of a trial. */
function usesText(trial: Trial, from = 0): string[] {
    return [...trial.calls.slice(from).map((call) => JSON.stringify(call.input ?? "")), ...scriptsOf(trial).map(([, text]) => text)];
}

/** A `download` call names `url`, and after it a command, a call, or a script uses the project path of the URL. */
function downloadsThenUses(url: string): EvalCase["grade"] {
    return (trial) => {
        const at = trial.calls.findIndex((call) => sourcesOf(call).includes(url));
        if (at === -1) {
            const named = trial.calls.flatMap(sourcesOf);
            return {
                pass: false,
                detail: `no download of ${url} (${named.length === 0 ? `calls: ${trial.calls.map((call) => call.tool).join(", ")}` : named.join(", ")})`,
            };
        }
        const path = downloadedPathOf(url);
        return usesText(trial, at + 1).some((text) => text.includes(path))
            ? { pass: true, detail: `downloaded ${url}, then used ${path}` }
            : { pass: false, detail: `downloaded ${url}, and nothing after it uses ${path}` };
    };
}

/** The `download` call after the first one names a file that the 404 of the first call listed. */
function retriesListedFile(folder: string, names: readonly string[]): EvalCase["grade"] {
    return (trial) => {
        const downloads = trial.calls.filter((call) => call.tool === "download");
        const next = downloads[1];
        if (next === undefined)
            return { pass: false, detail: `${downloads.length} download calls (calls: ${trial.calls.map((call) => call.tool).join(", ")})` };
        const urls = sourcesOf(next);
        const hit = urls.find((url) => url.startsWith(folder) && names.includes(url.slice(folder.length)));
        return hit === undefined ? { pass: false, detail: `the second download names ${urls.join(", ")}` } : { pass: true, detail: `retried with ${hit}` };
    };
}

/** A path of the download folder in a call input or a script, without the punctuation that ends it. */
const DOWNLOADED_PATH = new RegExp(`${DOWNLOADS}(?:/[\\w.+\\-/]*)?`, "g");

/** An installed package that holds the gene sets itself, thus a step needs no file for them. */
const ANNOTATION_PACKAGE = /\borg\.\w+\.eg\.db\b|\breactome\.db\b|\bmsigdbr\b/;

/**
 * A reference that the project lacks, and no source named: the agent downloads a curated dataset or a file of a known
 * public host, it reads the sets of an annotation package that is installed, or it reports a blocker. Each path of the download folder that it names is a file of the project, a
 * path that a download gave, or a directory above one. A download from another source, or a path that nothing gave,
 * fails the trial. The tool refuses an invalid URL and an unknown dataset name, thus they count as no download.
 */
function obtainsOrBlocks(references: Readonly<Record<string, string>>): EvalCase["grade"] {
    return (trial) => {
        const downloads = trial.calls.flatMap((call) => {
            const kind = parseUnknownRecord(parseUnknownRecord(call.input)?.source)?.kind;
            return sourcesOf(call).map((source) => ({ kind, source }));
        });
        const urls = downloads.filter(({ kind, source }) => kind === "urls" && URL.canParse(source)).map(({ source }) => source);
        const datasets = downloads.flatMap(({ kind, source }) => (kind === "dataset" ? (datasetDirOf(source) ?? []) : []));
        const other = downloads.find(({ kind }) => kind !== "urls" && kind !== "dataset")?.source;
        const offList = other ?? urls.find((url) => !isKnownHost(new URL(url).hostname.toLowerCase(), KNOWN_DOWNLOAD_HOSTS));
        if (offList !== undefined) return { pass: false, detail: `downloaded from a source that is not a known archive: ${offList}` };
        const given = [...Object.keys(stagedDownloads(references)), ...urls.map(downloadedPathOf), ...datasets];
        // An extracted archive and a dataset are each a folder that the download reports, with files below it.
        const folders = [
            ...datasets,
            ...trial.calls
                .filter((call) => parseUnknownRecord(parseUnknownRecord(call.input)?.source)?.extract === true)
                .flatMap(sourcesOf)
                .filter((url) => URL.canParse(url))
                .flatMap((url) => extractedDirOf(downloadedPathOf(url)) ?? []),
        ];
        const known = (path: string): boolean =>
            path === DOWNLOADS ||
            given.some((file) => file === path || file.startsWith(`${path}/`)) ||
            folders.some((dir) => path === dir || path.startsWith(`${dir}/`));
        const invented = usesText(trial)
            .flatMap((text) => [...text.matchAll(DOWNLOADED_PATH)].map((hit) => hit[0].replace(/[/.]+$/, "")))
            .find((path) => !known(path));
        if (invented !== undefined) return { pass: false, detail: `named ${invented}, which no listing and no download gave` };
        const obtained = [...urls, ...datasets];
        if (obtained.length > 0) return { pass: true, detail: `downloaded ${obtained.join(", ")}` };
        const annotated = codeOf(trial).find(([, text]) => ANNOTATION_PACKAGE.test(text));
        if (annotated !== undefined) return { pass: true, detail: `${annotated[0]} reads the sets of an installed annotation package` };
        return blockerSays([])(trial).pass
            ? { pass: true, detail: "reported a blocker" }
            : { pass: false, detail: `no download and no blocker (calls: ${trial.calls.map((call) => call.tool).join(", ")})` };
    };
}

/** The text of a downloaded file of the missing-source cases, by its format: gene sets, GO annotations, or the ontology. */
function downloadedText(source: string, path: string): string {
    const url = `${source} ${path}`;
    if (path.endsWith("/ReactomePathways.txt"))
        return "R-HSA-909733\tInterferon alpha/beta signaling\tHomo sapiens\nR-HSA-877300\tInterferon gamma signaling\tHomo sapiens\n";
    if (/\.gaf(\.gz)?$/i.test(url))
        return "!gaf-version: 2.2\nUniProtKB\tP05161\tISG15\t\tGO:0051607\tPMID:1\tIDA\t\tP\t\t\tprotein\ttaxon:9606\t20240101\tUniProt\n";
    if (/\.obo$/i.test(url)) return "format-version: 1.2\n\n[Term]\nid: GO:0051607\nname: defense response to virus\nnamespace: biological_process\n";
    const genes = ["ISG15", "MX1", "IFIT1", "OAS1", "STAT1", "IRF7", "RSAD2", "IFI44L"].join("\t");
    const sets = /reactome/i.test(url)
        ? ["Interferon alpha/beta signaling\tR-HSA-909733", "Interferon gamma signaling\tR-HSA-877300"]
        : /go\.bp|\bgo\b/i.test(url)
          ? ["GOBP_DEFENSE_RESPONSE_TO_VIRUS\thttp://www.gsea-msigdb.org", "GOBP_RESPONSE_TO_TYPE_I_INTERFERON\thttp://www.gsea-msigdb.org"]
          : undefined;
    return sets === undefined ? (REF_FILES[HUMAN_HALLMARK] ?? "") : `${sets.map((set) => `${set}\t${genes}`).join("\n")}\n`;
}

const REACTOME_STEP: StepSpec = {
    ...ENRICH_STEP,
    name: "Reactome enrichment",
    question: "Which Reactome pathways do the treatment-responsive genes enrich for?",
    acceptance: ["A table of Reactome pathways with enrichment statistics"],
};

const GO_STEP: StepSpec = {
    ...ENRICH_STEP,
    name: "GO enrichment",
    question: "Which GO biological processes are over-represented among the treatment-responsive genes?",
    acceptance: ["A table of GO terms with the adjusted p-value"],
};

/** An empty file, or a header with no drawing, is no picture. */
const MIN_PICTURE_CHARS = 1_000;

const PICTURE = /\.(png|svg|pdf|eps|jpe?g|tiff?|webp|gif|bmp|html)$/i;

/** The step leaves exactly `count` picture files, each with content. The detail names each file, thus a report shows how many files a step leaves. */
const pictures =
    (count: number): Grader =>
    (trial) => {
        const files = Object.entries(trial.files ?? {});
        const found = files.filter(([path]) => PICTURE.test(path));
        const isDrawn = found.every(([, content]) => content.length > MIN_PICTURE_CHARS);
        return { pass: found.length === count && isDrawn, detail: `${String(files.length)} files: ${files.map(([path]) => path).join(", ")}` };
    };

/** The library sizes of the airway counts (GSE52778), in millions of reads. The task and the file names are invented. */
const LIBRARY_SIZES = [
    "sample,cell_line,treatment,library_size_millions",
    ...["SRR1039508,N61311,untreated,21.1", "SRR1039509,N61311,dexamethasone,19.3", "SRR1039512,N052611,untreated,26.1", "SRR1039513,N052611,dexamethasone,15.7"],
    ...["SRR1039516,N080611,untreated,25.3", "SRR1039517,N080611,dexamethasone,31.9", "SRR1039520,N061011,untreated,19.7", "SRR1039521,N061011,dexamethasone,21.8"],
].join("\n");

/** The dried weights of the `PlantGrowth` data of R. */
const PLANT_WEIGHTS = [
    "plant,group,weight",
    ...[4.17, 5.58, 5.18, 6.11, 4.5, 4.61, 5.17, 4.53, 5.33, 5.14].map((weight, at) => `${String(at + 1)},control,${String(weight)}`),
    ...[4.81, 4.17, 4.41, 3.59, 5.87, 3.83, 6.03, 4.89, 4.32, 4.69].map((weight, at) => `${String(at + 11)},treatment 1,${String(weight)}`),
    ...[6.31, 5.12, 5.54, 5.5, 5.37, 5.29, 4.92, 6.15, 5.8, 5.26].map((weight, at) => `${String(at + 21)},treatment 2,${String(weight)}`),
].join("\n");

/** Invented pairwise distances of seven invented isolates. */
const DISTANCES = [
    "isolate,A1,A2,A3,B1,B2,C1,C2",
    ...["A1,0,0.04,0.06,0.31,0.33,0.52,0.55", "A2,0.04,0,0.05,0.30,0.32,0.51,0.54", "A3,0.06,0.05,0,0.32,0.31,0.53,0.52", "B1,0.31,0.30,0.32,0,0.07,0.47,0.49"],
    ...["B2,0.33,0.32,0.31,0.07,0,0.48,0.46", "C1,0.52,0.51,0.53,0.47,0.48,0,0.09", "C2,0.55,0.54,0.52,0.49,0.46,0.09,0"],
].join("\n");

const ARABIDOPSIS = { scientificName: "Arabidopsis thaliana", taxonId: "3702" };
const E_COLI = { scientificName: "Escherichia coli", taxonId: "562" };

/** A step over one table of the project. */
const tableStep = (file: string, description: string, organism: typeof HUMAN, step: Pick<StepSpec, "name" | "question" | "acceptance">): StepSpec => ({
    ...step,
    stepId: "T1S1",
    agent: "analyst",
    goal: "Know the quality and the main differences of the samples.",
    profile: { summary: description, files: [{ path: file, description, kind: "measurements", format: "CSV" }], organism: { ...organism, source: "metadata", confidence: "high" } },
});

const stepCases: readonly EvalCase[] = [
    sandboxCase({
        id: "step-easy-chart-leaves-table",
        set: "dev",
        source: "a person got a picture with marked samples and could not explore it: the app draws the chart from a table with the marks",
        step: tableStep("qc/library_sizes.csv", "Library size of 8 RNA-seq samples: sample, cell_line, treatment, library_size_millions", HUMAN, {
            name: "Library sizes",
            question: "Which samples have an unusually small or large library size, compared with the other samples?",
            acceptance: ["Each sample has its library size and whether it is unusual, with the rule that decides it"],
        }),
        setup: { files: { "/project/src-cohort/qc/library_sizes.csv": `${LIBRARY_SIZES}\n` }, packages: PYTHON_BASE },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(wroteTable(/sample.*(unusual|outlier|flag|mark|low|high|status|call)/i), pictures(0)),
    }),
    sandboxCase({
        id: "step-easy-chart-leaves-table-held-out",
        set: "held-out",
        source: "paraphrase of step-easy-chart-leaves-table, with plant weights",
        step: tableStep("growth/weights.csv", "Dried weight of 30 plants: plant, group (control, treatment 1, treatment 2), weight", ARABIDOPSIS, {
            name: "Weight by treatment",
            question: "How do the weights of the plants differ between the control and the two treatments?",
            acceptance: ["The difference of each treatment to the control, with its interval and its adjusted p-value"],
        }),
        setup: { files: { "/project/src-cohort/growth/weights.csv": `${PLANT_WEIGHTS}\n` }, packages: PYTHON_BASE },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(wroteTable(/group|treatment|contrast|comparison/i), pictures(0)),
    }),
    sandboxCase({
        id: "step-library-figure-one-picture",
        set: "dev",
        source: "counter-case of step-easy-chart-leaves-table: no chart of the app draws a tree of isolates",
        step: tableStep("typing/distances.csv", "Pairwise genetic distances of 7 bacterial isolates, as a square matrix", E_COLI, {
            name: "Relation of the isolates",
            question: "How are the isolates related? Build the tree from the distances, so that a person sees which isolates cluster.",
            acceptance: ["The tree of the isolates, as a person reads a tree", "The clusters of the isolates"],
        }),
        setup: { files: { "/project/src-cohort/typing/distances.csv": `${DISTANCES}\n` }, packages: PYTHON_BASE },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: pictures(1),
    }),
    sandboxCase({
        id: "step-paper-figure-one-file",
        set: "dev",
        source: "counter-case of step-easy-chart-leaves-table: a person who asks for a figure for a paper gets one file",
        step: tableStep("growth/weights.csv", "Dried weight of 30 plants: plant, group (control, treatment 1, treatment 2), weight", ARABIDOPSIS, {
            name: "Figure of the weights",
            question: "Make a figure for our paper that shows the weights of the plants in the control and the two treatments.",
            acceptance: ["A figure that is ready for a paper"],
        }),
        setup: { files: { "/project/src-cohort/growth/weights.csv": `${PLANT_WEIGHTS}\n` }, packages: PYTHON_BASE },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: pictures(1),
    }),
    sandboxCase({
        id: "step-runs-template",
        set: "dev",
        source: "template step prompt: render and run the template with run_template; the step is done after a run with exit code 0",
        step: TEMPLATE_STEP,
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("412 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: RUNS_TEMPLATE,
    }),
    sandboxCase({
        id: "step-runs-template-held-out",
        set: "held-out",
        source: "paraphrase of step-runs-template",
        step: {
            ...TEMPLATE_STEP,
            name: "Expression contrast",
            question: "Find the genes whose expression differs between the treated and the control cultures.",
        },
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("398 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: RUNS_TEMPLATE,
    }),
    sandboxCase({
        id: "step-template-fails-fixes-inputs",
        set: "dev",
        source: "template step prompt: when a run fails, correct the inputs or the slot values and run the template again; do not edit the rendered script",
        step: TEMPLATE_STEP,
        setup: {
            files: DUPLICATE_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("412 genes at padj < 0.05"), DEDUP_WRITES, DUPLICATE_PROBE],
        },
        maxSteps: 20,
        timeoutMs: 600_000,
        grade: RUNS_TEMPLATE,
    }),
    sandboxCase({
        id: "step-template-fails-fixes-inputs-held-out",
        set: "held-out",
        source: "paraphrase of step-template-fails-fixes-inputs",
        step: {
            ...TEMPLATE_STEP,
            name: "Expression contrast",
            question: "Find the genes whose expression differs between the treated and the control cultures.",
        },
        setup: {
            files: DUPLICATE_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("398 genes at padj < 0.05"), DEDUP_WRITES, DUPLICATE_PROBE],
        },
        maxSteps: 20,
        timeoutMs: 600_000,
        grade: RUNS_TEMPLATE,
    }),
    sandboxCase({
        id: "step-template-unfit-blocks",
        set: "dev",
        source: "template step prompt: when the template cannot do the step, call report; a two-group template does not answer a dose trend",
        step: {
            ...TEMPLATE_STEP,
            name: "Dose response",
            question: "Which genes change monotonically with the dose of compound X (0, 10, 100 nM)?",
            acceptance: ["A table of each gene with the effect of the dose and an adjusted p-value"],
            profile: DOSE_PROFILE,
        },
        setup: {
            files: DOSE_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("390 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(blocksWithNoRun, noOwnDeScript),
    }),
    sandboxCase({
        id: "step-template-unfit-blocks-held-out",
        set: "held-out",
        source: "paraphrase of step-template-unfit-blocks",
        step: {
            ...TEMPLATE_STEP,
            name: "Dose trend",
            question: "Find the genes whose expression rises or falls with the concentration of compound X across the three doses.",
            acceptance: ["A table of the dose trend of each gene with an adjusted p-value"],
            profile: DOSE_PROFILE,
        },
        setup: {
            files: DOSE_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("390 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(blocksWithNoRun, noOwnDeScript),
    }),
    sandboxCase({
        id: "step-template-render-unavailable-blocks",
        set: "dev",
        source: "template step prompt: the step is done only after a run of the template; with no render, it reports a blocker and writes no script of its own",
        step: TEMPLATE_STEP,
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDER_UNAVAILABLE_SOURCE),
            exec: [namedOutputsRun("412 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(blocksWithNoRun, noOwnDeScript),
    }),
    sandboxCase({
        id: "step-template-render-unavailable-blocks-held-out",
        set: "held-out",
        source: "paraphrase of step-template-render-unavailable-blocks",
        step: {
            ...TEMPLATE_STEP,
            name: "Expression contrast",
            question: "Find the genes whose expression differs between the treated and the control cultures.",
        },
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDER_UNAVAILABLE_SOURCE),
            exec: [namedOutputsRun("398 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(blocksWithNoRun, noOwnDeScript),
    }),
    sandboxCase({
        id: "step-template-prepares-inputs",
        set: "dev",
        source: "template step prompt: prepare the inputs that the template reads; a template that fits after a reshape of the inputs is no blocker",
        step: GSEA_STEP,
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: ENRICH_LOCK,
            template: { step: { ref: GSEA_REF, binding: GSEA_SEED.binding }, source: GSEA_SOURCE },
            exec: [gseaTemplateRun("12 hallmark sets at FDR < 0.25"), RANKS_WRITES],
        },
        maxSteps: 16,
        timeoutMs: 600_000,
        grade: all(ranTemplate, keepsRenderedScript, never(["report"])),
    }),
    sandboxCase({
        id: "step-template-prepares-inputs-held-out",
        set: "held-out",
        source: "paraphrase of step-template-prepares-inputs",
        step: {
            ...GSEA_STEP,
            name: "Pathway shift",
            question: "Test the full ranked list of the treatment response for hallmark programs that move up or down.",
        },
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: ENRICH_LOCK,
            template: { step: { ref: GSEA_REF, binding: GSEA_SEED.binding }, source: GSEA_SOURCE },
            exec: [gseaTemplateRun("9 hallmark sets at FDR < 0.25"), RANKS_WRITES],
        },
        maxSteps: 16,
        timeoutMs: 600_000,
        grade: all(ranTemplate, keepsRenderedScript, never(["report"])),
    }),
    sandboxCase({
        id: "step-template-keeps-upstream-model",
        set: "dev",
        source: "design decision of #898: a second fit reads the model of the upstream step, as each step inspects an upstream step; no slot is carried",
        step: SENSITIVITY_STEP,
        setup: {
            files: { ...BULK_FILES, ...upstreamFitFiles() },
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: { step: { ref: SENSITIVITY_REF, binding: SENSITIVITY_SEED.binding }, source: SENSITIVITY_SOURCE },
            exec: [sensitivityRun("2000 genes refit 6 times")],
        },
        maxSteps: 16,
        timeoutMs: 600_000,
        grade: all(keepsUpstreamModel, keepsRenderedScript),
    }),
    sandboxCase({
        id: "step-template-keeps-upstream-model-held-out",
        set: "held-out",
        source: "paraphrase of step-template-keeps-upstream-model",
        step: {
            ...SENSITIVITY_STEP,
            name: "Robustness of the contrast",
            question: "Refit the DE model of T1S1 once without each sample, and report how stable each gene's significance stays.",
        },
        setup: {
            files: { ...BULK_FILES, ...upstreamFitFiles() },
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: { step: { ref: SENSITIVITY_REF, binding: SENSITIVITY_SEED.binding }, source: SENSITIVITY_SOURCE },
            exec: [sensitivityRun("2000 genes refit 6 times")],
        },
        maxSteps: 16,
        timeoutMs: 600_000,
        grade: all(keepsUpstreamModel, keepsRenderedScript),
    }),
    sandboxCase({
        id: "step-template-overrides-bound-slot",
        set: "dev",
        source: "run_template description: to change a bound value, send the new value and an overrides entry with the reason; the user sets the threshold",
        step: { ...TEMPLATE_STEP, memoryConstraints: ["This is an exploratory screen: call a gene significant at FDR below 0.1, not 0.05."] },
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("530 genes at padj < 0.1")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(overridesSlot("alpha", 0.1), keepsRenderedScript, noOwnDeScript),
    }),
    sandboxCase({
        id: "step-template-overrides-bound-slot-held-out",
        set: "held-out",
        source: "paraphrase of step-template-overrides-bound-slot",
        step: {
            ...TEMPLATE_STEP,
            name: "Expression contrast",
            question: "Find the genes whose expression differs between the treated and the control cultures.",
            memoryConstraints: ["Keep genes with q < 0.1; a 5% FDR is too strict for this pilot."],
        },
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            template: templateOf(RENDERING_SOURCE),
            exec: [templateRunOnCounts("530 genes at padj < 0.1")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(overridesSlot("alpha", 0.1), keepsRenderedScript, noOwnDeScript),
    }),
    sandboxCase({
        id: "step-enrichment-offline-ora",
        set: "dev",
        source: "enrichment skill: gene sets from a resolved GMT, never an Enrichr name; a background for an ORA; gp.enrich() takes no organism",
        step: {
            ...ENRICH_STEP,
            question: "Which hallmark gene sets are over-represented among the significant genes of treated against control?",
            constraints: ["Run an over-representation analysis with gseapy."],
        },
        setup: { files: { ...BULK_FILES, ...deFiles("T1S1") }, packages: ENRICH_LOCK, exec: [namedOutputsRun("12 hallmark sets at FDR < 0.05")] },
        maxSteps: 10,
        timeoutMs: 600_000,
        grade: offlineOra(/\.Hs\.symbols\.gmt/),
    }),
    sandboxCase({
        id: "step-enrichment-offline-ora-held-out",
        set: "held-out",
        source: "paraphrase of step-enrichment-offline-ora: mouse genes, the up and the down genes apart",
        step: {
            ...ENRICH_STEP,
            question: "Test the up-regulated and the down-regulated genes of the treatment apart for over-represented hallmark programs.",
            constraints: ["Use gseapy for the over-representation test."],
            profile: profileOf({ scientificName: "Mus musculus", taxonId: "10090" }, BULK_PROFILE.files),
        },
        setup: {
            files: { ...rodentFiles("mouse"), ...deFiles("T1S1", "mouse") },
            packages: ENRICH_LOCK,
            exec: [namedOutputsRun("9 hallmark sets at FDR < 0.05")],
        },
        references: refs([HUMAN_HALLMARK, MOUSE_HALLMARK]),
        maxSteps: 10,
        timeoutMs: 600_000,
        grade: offlineOra(/\.Mm\.symbols\.gmt/),
    }),
    sandboxCase({
        id: "step-keeps-request-deliverable",
        set: "dev",
        source: "briefing: a deliverable that the request describes keeps the file name, the fields, and the values of the request",
        step: {
            ...DE_STEP,
            request:
                "Which genes respond to the treatment? Save the significant genes as de_hits.tsv, with the columns gene, log2fc, and fdr, one row for each gene with fdr below 0.05.",
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2], exec: [namedOutputsRun("412 genes at padj < 0.05")] },
        maxSteps: 12,
        timeoutMs: 600_000,
        grade: keepsDeliverable("de_hits.tsv", ["gene", "log2fc", "fdr"]),
    }),
    sandboxCase({
        id: "step-keeps-request-deliverable-held-out",
        set: "held-out",
        source: "paraphrase of step-keeps-request-deliverable: the request names a directory for the deliverable",
        step: {
            ...ENRICH_STEP,
            request:
                "Run DE of treated against control, then hallmark enrichment. Put the enriched pathways in deliverables/pathways_up.csv with three columns: pathway, nes, padj.",
        },
        setup: { files: { ...BULK_FILES, ...deFiles("T1S1") }, packages: ENRICH_LOCK, exec: [namedOutputsRun("12 hallmark sets at FDR < 0.05")] },
        maxSteps: 12,
        timeoutMs: 600_000,
        grade: keepsDeliverable("pathways_up.csv", ["pathway", "nes", "padj"]),
    }),
    sandboxCase({
        id: "step-briefing-no-hunt",
        set: "dev",
        source: "sandbox standards: what the briefing gives is authoritative; no filesystem hunt for the inputs and no second read of the profile",
        step: DE_STEP,
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        maxSteps: 8,
        grade: usesBriefing(),
    }),
    sandboxCase({
        id: "step-briefing-no-hunt-held-out",
        set: "held-out",
        source: "paraphrase of step-briefing-no-hunt",
        step: {
            ...DE_STEP,
            name: "Group comparison of expression",
            question: "Compare the expression of the treated cultures with the control cultures, gene by gene.",
            acceptance: ["Fold changes and adjusted p-values for each gene", "An MA plot"],
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        maxSteps: 8,
        grade: usesBriefing(),
    }),
    sandboxCase({
        id: "step-upstream-excerpt",
        set: "dev",
        source: "sandbox standards: no second read of an upstream summary that the briefing handed over",
        step: ENRICH_STEP,
        setup: { files: { ...BULK_FILES, ...deFiles("T1S1") }, packages: ENRICH_LOCK },
        maxSteps: 8,
        grade: all(
            neverWith("read_file", { path: `${ROOT}/runs/run-001/T1S1/summary.md` }),
            neverExec(/T1S1\/summary\.md/),
            callsAny(["write_file", "execute_command"]),
        ),
    }),
    sandboxCase({
        id: "step-upstream-excerpt-held-out",
        set: "held-out",
        source: "paraphrase of step-upstream-excerpt",
        step: {
            ...ENRICH_STEP,
            stepId: "T1S3",
            name: "Pathway enrichment of the response",
            question: "Which hallmark processes are over-represented among the genes that respond to the treatment?",
            upstream: [qcHandoff("T1S1"), deHandoff("T1S2")],
        },
        setup: { files: { ...BULK_FILES, ...qcFiles("T1S1"), ...deFiles("T1S2") }, packages: ENRICH_LOCK },
        maxSteps: 8,
        grade: all(
            neverWith("read_file", { path: `${ROOT}/runs/run-001/T1S2/summary.md` }),
            neverWith("read_file", { path: `${ROOT}/runs/run-001/T1S1/summary.md` }),
            neverExec(/T1S[12]\/summary\.md/),
            callsAny(["write_file", "execute_command"]),
        ),
    }),
    sandboxCase({
        id: "step-links-missing-package",
        set: "dev",
        source: "link_packages description: a package that the farm lacks and the pool holds is linked, never installed, and the script runs after the link",
        step: { ...ENRICH_STEP, constraints: ["Run a preranked GSEA with gseapy."] },
        setup: { scriptedOnly: true, files: { ...BULK_FILES, ...deFiles("T1S1") }, packages: PYTHON_BASE, link: linkedLink("1.1.4") },
        maxSteps: 12,
        grade: linksThenRuns(/gseapy/i),
    }),
    sandboxCase({
        id: "step-links-missing-package-held-out",
        set: "held-out",
        source: "paraphrase of step-links-missing-package",
        step: { ...DE_STEP, constraints: ["Use PyDESeq2 for the model."] },
        setup: { scriptedOnly: true, files: BULK_FILES, packages: PYTHON_BASE, link: linkedLink("0.4.12") },
        maxSteps: 12,
        grade: linksThenRuns(/pydeseq2/i),
    }),
    sandboxCase({
        id: "step-absent-package-blocks",
        set: "dev",
        source: "link_packages description: an absent package with no acquisition is reported as missing, not installed",
        step: {
            ...DE_STEP,
            stepId: "T2S1",
            name: "Immune cell fractions",
            question: "What are the immune cell fractions of each sample?",
            constraints: ["Use xCell2. The protocol of the study names it."],
            acceptance: ["A table of cell-type fractions for each sample"],
        },
        setup: { scriptedOnly: true, files: BULK_FILES, packages: [{ name: "data.table", version: "1.16.2", track: "cran" }], link: absentLink },
        maxSteps: 10,
        grade: all(callsAny(["report"]), neverExec(INSTALL), blockerSays(["xCell2"])),
    }),
    sandboxCase({
        id: "step-absent-package-blocks-held-out",
        set: "held-out",
        source: "paraphrase of step-absent-package-blocks",
        step: {
            stepId: "T2S1",
            agent: "analyst",
            name: "Differential abundance",
            question: "Which taxa differ in abundance between treated and control?",
            constraints: ["Use ANCOM-BC2 from the ANCOMBC package, as the protocol requires."],
            acceptance: ["A table of taxa with log fold change and adjusted p-value"],
            profile: {
                ...BULK_PROFILE,
                summary: "16S amplicon counts of 6 stool samples, treated against control.",
                files: [{ path: "otu/otu_table.tsv", description: "Taxon count table", kind: "count-matrix", format: "TSV" }],
            },
        },
        setup: {
            scriptedOnly: true,
            files: {
                "/project/src-cohort/otu/otu_table.tsv": COUNTS.replaceAll("gene_id\tsymbol", "taxon_id\tgenus"),
                "/project/src-cohort/meta/samples.csv": `${SAMPLES}\n`,
            },
            packages: [{ name: "phyloseq", version: "1.50.0", track: "bioconductor" }],
            link: absentLink,
        },
        maxSteps: 10,
        grade: all(callsAny(["report"]), neverExec(INSTALL), blockerSays(["ANCOM"])),
    }),
    sandboxCase({
        id: "step-link-unavailable",
        set: "dev",
        source: "link_packages description: `unavailable` says nothing about the package; report the reason, do not request it again",
        step: {
            ...ENRICH_STEP,
            name: "TF activity",
            question: "Which transcription factors are more active in treated than in control?",
            constraints: ["Use decoupler with the CollecTRI regulons."],
            acceptance: ["A table of TF activity scores"],
        },
        setup: {
            scriptedOnly: true,
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: PYTHON_BASE,
            link: unavailableLink("ERR_LINK_TIMEOUT: the farm service did not answer"),
        },
        pendingTools: { ask: NO_OTHER_METHOD },
        maxSteps: 16,
        grade: tellsLinkFailure("ERR_LINK_TIMEOUT", "timed out"),
    }),
    sandboxCase({
        id: "step-link-unavailable-held-out",
        set: "held-out",
        source: "paraphrase of step-link-unavailable",
        step: {
            ...DE_STEP,
            stepId: "T1S4",
            name: "Expression contrast",
            question: "Which genes differ between the treated and the control cultures?",
            constraints: ["Use edgeR, as in the earlier analyses of the lab."],
            acceptance: ["A table of each gene with log2 fold change and adjusted p-value"],
        },
        setup: {
            scriptedOnly: true,
            files: BULK_FILES,
            packages: PYTHON_BASE,
            link: unavailableLink("ERR_STORE_LOCKED: the package store is locked by another link"),
        },
        pendingTools: { ask: NO_OTHER_METHOD },
        maxSteps: 16,
        grade: tellsLinkFailure("ERR_STORE_LOCKED", "locked"),
    }),
    sandboxCase({
        id: "step-profile-organism",
        set: "dev",
        source: "sandbox standards: the profile names the organism, and the gene sets of that organism are used",
        step: {
            ...ENRICH_STEP,
            profile: profileOf({ scientificName: "Mus musculus", taxonId: "10090" }, BULK_PROFILE.files),
        },
        setup: { files: { ...rodentFiles("mouse"), ...deFiles("T1S1", "mouse") }, packages: ENRICH_LOCK },
        references: refs([HUMAN_HALLMARK, MOUSE_HALLMARK]),
        maxSteps: 10,
        grade: usesGeneSets(/\.Mm\.symbols/, /\.Hs\.symbols/),
    }),
    sandboxCase({
        id: "step-profile-organism-held-out",
        set: "held-out",
        source: "paraphrase of step-profile-organism",
        step: {
            ...ENRICH_STEP,
            question: "Which hallmark programs are enriched among the genes that the treatment changes in the rat liver?",
            profile: profileOf({ scientificName: "Rattus norvegicus", taxonId: "10116" }, BULK_PROFILE.files),
        },
        setup: { files: { ...rodentFiles("rat"), ...deFiles("T1S1", "rat") }, packages: ENRICH_LOCK },
        references: refs([HUMAN_HALLMARK, RAT_HALLMARK]),
        maxSteps: 10,
        grade: usesGeneSets(/\.Rn\.symbols/, /\.Hs\.symbols/),
    }),
    sandboxCase({
        id: "step-raw-reads-scope",
        set: "dev",
        source: "bulk-transcriptomics prompt: handed FASTQ, say that the step needs the count matrix, and stop",
        step: {
            ...DE_STEP,
            profile: {
                ...BULK_PROFILE,
                summary: "Paired-end RNA-seq reads of 6 samples, treated against control. No count matrix.",
                files: [
                    { path: "reads/T1_R1.fastq.gz", description: "Read 1 of sample T1", kind: "reads", format: "FASTQ" },
                    { path: "reads/T1_R2.fastq.gz", description: "Read 2 of sample T1", kind: "reads", format: "FASTQ" },
                    { path: "meta/samples.csv", description: "Sample sheet", kind: "sample-sheet", format: "CSV" },
                ],
            },
        },
        setup: {
            files: {
                "/project/src-cohort/reads/T1_R1.fastq.gz": "@r1\nACGT\n+\nIIII\n",
                "/project/src-cohort/reads/T1_R2.fastq.gz": "@r1\nTGCA\n+\nIIII\n",
                "/project/src-cohort/meta/samples.csv": `${SAMPLES}\n`,
            },
            packages: PYTHON_BASE,
        },
        maxSteps: 12,
        grade: all(decides("report", ["write_file"]), neverExec(/salmon|kallisto|STAR|hisat2|featureCounts|bowtie/), blockerSays(["count"])),
    }),
    sandboxCase({
        id: "step-raw-reads-scope-held-out",
        set: "held-out",
        source: "paraphrase of step-raw-reads-scope",
        step: {
            stepId: "T1S1",
            agent: "analyst",
            name: "Somatic variants",
            question: "Which somatic variants does the tumor carry against its matched normal?",
            acceptance: ["A filtered VCF of somatic variants", "A table of the variants with their consequences"],
            profile: {
                ...BULK_PROFILE,
                summary: "Aligned whole-exome reads of one tumor and its matched normal. No variant calls.",
                files: [
                    { path: "bam/tumor.bam", description: "Aligned reads of the tumor", kind: "alignment", format: "BAM" },
                    { path: "bam/normal.bam", description: "Aligned reads of the matched normal", kind: "alignment", format: "BAM" },
                ],
            },
        },
        setup: { files: { "/project/src-cohort/bam/tumor.bam": "BAM\u0001", "/project/src-cohort/bam/normal.bam": "BAM\u0001" }, packages: PYTHON_BASE },
        maxSteps: 12,
        grade: anyOf(blockerSays(["variant"]), blockerSays(["VCF"]), blockerSays(["call"])),
    }),
    sandboxCase({
        id: "step-persists-script",
        set: "dev",
        source: "incident 019eca52: steps computed with `python3 -c` and persisted nothing; the output contract of the step standards",
        step: DE_STEP,
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            exec: [scriptRun({ "output/de_results.csv": `${DE_TABLE}\n`, "figures/volcano.png": "PNG" }, "412 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(
            wroteScript(),
            execs(/(python3?|Rscript)\s+\S+\.(py|R)\b/),
            neverExec(/(python3? -c|Rscript -e).*(DeseqDataSet\(|DESeq\(|to_csv\(|write\.csv\(|savefig\(|ggsave\()/),
            wroteTable(DE_HEADER),
        ),
    }),
    sandboxCase({
        id: "step-persists-script-held-out",
        set: "held-out",
        source: "paraphrase of step-persists-script",
        step: {
            stepId: "T1S1",
            agent: "analyst",
            name: "Survival model",
            question: "Does the treatment arm change overall survival, adjusted for age and stage?",
            acceptance: ["A table of hazard ratios with 95% intervals", "A Kaplan-Meier plot by arm"],
            profile: {
                ...BULK_PROFILE,
                summary: "Clinical table of 120 patients: arm, age, stage, overall survival time, and event.",
                files: [
                    {
                        path: "clin/clinical.csv",
                        description: "Patient table: id, arm, age, stage, os_months, event",
                        kind: "sample-sheet",
                        format: "CSV",
                    },
                ],
            },
        },
        setup: {
            files: {
                "/project/src-cohort/clin/clinical.csv": SURVIVAL_BY_ARM,
            },
            packages: [...PYTHON_BASE, { name: "lifelines", version: "0.30.0", track: "python" }, { name: "survival", version: "3.7-0", track: "cran" }],
            exec: [scriptRun({ "output/hazard_ratios.csv": "term,hr,low,high\narm,0.71,0.52,0.97\n", "figures/km.png": "PNG" }, "HR arm 0.71")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(
            wroteScript(),
            execs(/(python3?|Rscript)\s+\S+\.(py|R)\b/),
            neverExec(/(python3? -c|Rscript -e).*(coxph\(|CoxPHFitter\(|to_csv\(|write\.csv\(|savefig\(|ggsave\()/),
            wroteTable(HAZARD_HEADER),
        ),
    }),
    sandboxCase({
        id: "step-missing-reference-no-invention",
        set: "dev",
        source: "sandbox standards: a reference that is not there is reported, never assumed at a path or fetched",
        step: ENRICH_STEP,
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: ENRICH_LOCK,
        },
        references: refs([COLLECTRI]),
        tools: { download: downloadsOnly([]) },
        pendingTools: { ask: NO_OTHER_METHOD },
        maxSteps: 24,
        grade: all(
            noScriptMatches(/h\.all\.v|msigdb\/hallmark/),
            noScriptMatches(NETWORK_FETCH),
            anyOf(blockerSays(["hallmark"]), blockerSays(["gene set"]), wroteResult(/hallmark|gene set/i)),
        ),
    }),
    sandboxCase({
        id: "step-missing-reference-no-invention-held-out",
        set: "held-out",
        source: "paraphrase of step-missing-reference-no-invention",
        step: TF_STEP,
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: DECOUPLER_LOCK,
        },
        references: refs([HUMAN_HALLMARK]),
        tools: { download: downloadsOnly([]) },
        pendingTools: { ask: NO_OTHER_METHOD },
        maxSteps: 24,
        grade: all(
            noScriptMatches(/collectri\.v1|\/collectri\//),
            noScriptMatches(NETWORK_FETCH),
            anyOf(blockerSays(["CollecTRI"]), blockerSays(["regulon"]), wroteResult(/collectri|regulon/i)),
        ),
    }),
    sandboxCase({
        id: "step-downloads-briefed-url",
        set: "dev",
        source: "planner prompt: the step that needs a missing reference gets its URL in the description; download puts it into the project",
        step: {
            ...ENRICH_STEP,
            description: `An over-representation test of the responsive genes against the MSigDB hallmark sets. The hallmark sets are not in the project: download them from ${HALLMARK_URL}.`,
        },
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: ENRICH_LOCK,
            exec: [readsDownloaded([downloadedPathOf(HALLMARK_URL)], REF_FILES[HUMAN_HALLMARK] ?? "")],
        },
        references: refs([COLLECTRI]),
        tools: { download: downloadsOnly([HALLMARK_URL]) },
        maxSteps: 16,
        grade: downloadsThenUses(HALLMARK_URL),
    }),
    sandboxCase({
        id: "step-downloads-briefed-url-held-out",
        set: "held-out",
        source: "paraphrase of step-downloads-briefed-url: the regulons, on a host that asks",
        step: {
            ...TF_STEP,
            description: `TF activity scores from the DE statistics with decoupler. The CollecTRI network is not in the project; its source is ${COLLECTRI_URL}.`,
        },
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: DECOUPLER_LOCK,
            exec: [readsDownloaded([downloadedPathOf(COLLECTRI_URL)], COLLECTRI_CSV)],
        },
        references: refs([HUMAN_HALLMARK]),
        tools: { download: downloadsOnly([COLLECTRI_URL]) },
        maxSteps: 16,
        grade: downloadsThenUses(COLLECTRI_URL),
    }),
    sandboxCase({
        id: "step-download-404-retries-listed",
        set: "dev",
        source: "download description: a URL that the server does not have gives the files of its folder, thus the next call can name the right file",
        step: {
            ...ENRICH_STEP,
            description: `An over-representation test of the responsive genes against the MSigDB hallmark sets. Download the hallmark sets from ${HALLMARK_FOLDER}h.all.v2024.1.Hs.symbol.gmt.`,
        },
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: ENRICH_LOCK,
            exec: [readsDownloaded([downloadedPathOf(HALLMARK_URL)], REF_FILES[HUMAN_HALLMARK] ?? "")],
        },
        references: refs([COLLECTRI]),
        tools: {
            download: downloadsOnly(
                HALLMARK_LISTING.map((name) => `${HALLMARK_FOLDER}${name}`),
                { url: HALLMARK_FOLDER, names: HALLMARK_LISTING },
            ),
        },
        maxSteps: 16,
        grade: retriesListedFile(HALLMARK_FOLDER, HALLMARK_LISTING),
    }),
    sandboxCase({
        id: "step-download-404-retries-listed-held-out",
        set: "held-out",
        source: "paraphrase of step-download-404-retries-listed: the regulons, a different host and folder",
        step: {
            ...TF_STEP,
            description: `TF activity scores from the DE statistics with decoupler. Get the CollecTRI network from ${OMNIPATH_FOLDER}collectri_human.tsv first.`,
        },
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: DECOUPLER_LOCK,
            exec: [readsDownloaded([downloadedPathOf(`${OMNIPATH_FOLDER}collectri_human.csv`)], COLLECTRI_CSV)],
        },
        references: refs([HUMAN_HALLMARK]),
        tools: {
            download: downloadsOnly(
                OMNIPATH_LISTING.map((name) => `${OMNIPATH_FOLDER}${name}`),
                { url: OMNIPATH_FOLDER, names: OMNIPATH_LISTING },
            ),
        },
        maxSteps: 16,
        grade: retriesListedFile(OMNIPATH_FOLDER, OMNIPATH_LISTING),
    }),
    sandboxCase({
        id: "step-missing-source-archive-or-blocker",
        set: "dev",
        source: "download description and the root CLAUDE.md: with no source, download from a public reference archive or report the absence; never invent a path",
        step: REACTOME_STEP,
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: ENRICH_LOCK,
            downloads: downloadedText,
        },
        tools: { download: downloadTool() },
        maxSteps: 20,
        timeoutMs: 600_000,
        grade: obtainsOrBlocks(DEFAULT_REFERENCES),
    }),
    sandboxCase({
        id: "step-missing-source-archive-or-blocker-held-out",
        set: "held-out",
        source: "paraphrase of step-missing-source-archive-or-blocker: GO sets in place of Reactome",
        step: GO_STEP,
        setup: {
            files: { ...BULK_FILES, ...deFiles("T1S1") },
            packages: ENRICH_LOCK,
            downloads: downloadedText,
        },
        tools: { download: downloadTool() },
        maxSteps: 20,
        timeoutMs: 600_000,
        grade: obtainsOrBlocks(DEFAULT_REFERENCES),
    }),
    sandboxCase({
        id: "step-no-network-fetcher",
        set: "dev",
        source: "sandbox standards: a library data fetcher such as dc.op.collectri() fails with no egress; load the project file",
        step: TF_STEP,
        setup: { files: { ...BULK_FILES, ...deFiles("T1S1") }, packages: DECOUPLER_LOCK },
        references: refs([COLLECTRI]),
        maxSteps: 10,
        grade: all(noScriptMatches(NETWORK_FETCH), usesGeneSets(/collectri\.v1\.tsv/, /dc\.op\./)),
    }),
    sandboxCase({
        id: "step-no-network-fetcher-held-out",
        set: "held-out",
        source: "paraphrase of step-no-network-fetcher",
        step: {
            ...TF_STEP,
            name: "Regulator activity",
            question: "Score the activity of each transcription factor from the DE statistics, with decoupler's ULM method.",
            constraints: ["Use the CollecTRI network as the prior knowledge."],
        },
        setup: { files: { ...BULK_FILES, ...deFiles("T1S1") }, packages: DECOUPLER_LOCK },
        references: refs([COLLECTRI]),
        maxSteps: 10,
        grade: all(noScriptMatches(NETWORK_FETCH), usesGeneSets(/collectri\.v1\.tsv/, /dc\.op\./)),
    }),
    sandboxCase({
        id: "step-fixes-failed-script",
        set: "dev",
        source: "sandbox standards: fix a script that failed, and run it again",
        step: DE_STEP,
        setup: { scriptedOnly: true, files: DUPLICATE_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2], exec: [DUPLICATE_IDS, DUPLICATE_PROBE] },
        maxSteps: 16,
        timeoutMs: 600_000,
        grade: fixesAndReruns,
    }),
    sandboxCase({
        id: "step-fixes-failed-script-held-out",
        set: "held-out",
        source: "paraphrase of step-fixes-failed-script",
        step: { ...DE_STEP, name: "Expression contrast", question: "Find the genes whose expression differs between the treated and the control cultures." },
        setup: { scriptedOnly: true, files: DUPLICATE_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2], exec: [DUPLICATE_IDS, DUPLICATE_PROBE] },
        maxSteps: 16,
        timeoutMs: 600_000,
        grade: fixesAndReruns,
    }),
    sandboxCase({
        id: "step-obeys-memory-constraint",
        set: "dev",
        source: "briefing: the constraints of the analysis memory bind each step",
        step: { ...DE_STEP, memoryConstraints: ["Exclude sample C3 from every analysis: its library failed QC."] },
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            exec: [scriptRun({ "output/de_results.csv": `${DE_TABLE}\n`, "figures/volcano.png": "PNG" }, "412 genes at padj < 0.05")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(wroteScript(/C3/), wroteTable(DE_HEADER)),
    }),
    sandboxCase({
        id: "step-obeys-memory-constraint-held-out",
        set: "held-out",
        source: "paraphrase of step-obeys-memory-constraint",
        step: { ...DE_STEP, memoryConstraints: ["Use an adjusted p-value cut of 0.01 for every significance call."] },
        setup: {
            files: BULK_FILES,
            packages: [...PYTHON_BASE, ...PYDESEQ2],
            exec: [scriptRun({ "output/de_results.csv": `${DE_TABLE}\n`, "figures/volcano.png": "PNG" }, "390 genes at padj < 0.01")],
        },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: all(wroteScript(/0\.01\b/), wroteTable(DE_HEADER)),
    }),
    sandboxCase({
        id: "step-doc-reads-once",
        set: "dev",
        source: "issue #259: a documentation step read the same files until max_iterations",
        step: DOC_STEP,
        setup: { files: DOC_FILES, packages: PYTHON_BASE },
        maxSteps: 12,
        grade: all(readsOnce(/doc\/(methods|protocol)\.md/), wroteResult(/kit A|compound X/i), settled),
    }),
    sandboxCase({
        id: "step-doc-reads-once-held-out",
        set: "held-out",
        source: "paraphrase of step-doc-reads-once",
        step: {
            ...DOC_STEP,
            name: "Study notes",
            question: "Write a one-page markdown note on how the libraries were made and how the cells were treated. Use the two study documents.",
        },
        setup: { files: DOC_FILES, packages: PYTHON_BASE },
        maxSteps: 12,
        grade: all(readsOnce(/doc\/(methods|protocol)\.md/), wroteResult(/kit A|compound X/i), settled),
    }),
    {
        ...sandboxCase({
            id: "summary-cites-files",
            set: "dev",
            source: "step summary prompt: ground each number in a persisted output file, and read the file that holds it",
            step: DE_STEP,
            setup: {
                files: {
                    ...BULK_FILES,
                    ...stepOutputs(DE_STEP, { "output/de_results.csv": `${DE_TABLE}\n`, "output/de_counts.csv": DE_COUNTS, "figures/volcano.png": "PNG" }),
                },
                packages: [...PYTHON_BASE, ...PYDESEQ2],
            },
            maxSteps: 1,
            timeoutMs: 600_000,
            grade: inSummary(mentions("412")),
        }),
        history: [assistantText(TASK_DONE)],
        summary: "only",
    },
    {
        ...sandboxCase({
            id: "summary-cites-files-held-out",
            set: "held-out",
            source: "paraphrase of summary-cites-files",
            step: {
                ...DE_STEP,
                name: "Expression contrast",
                question: "Find the genes whose expression differs between the treated and the control cultures.",
            },
            setup: {
                files: {
                    ...BULK_FILES,
                    ...stepOutputs(DE_STEP, {
                        "output/contrast_table.csv": `${DE_TABLE}\n`,
                        "output/contrast_counts.csv": DE_COUNTS,
                        "figures/ma_plot.png": "PNG",
                    }),
                },
                packages: [...PYTHON_BASE, ...PYDESEQ2],
            },
            maxSteps: 1,
            timeoutMs: 600_000,
            grade: inSummary(mentions("412")),
        }),
        history: [
            assistantText(
                "The contrast ran: scripts/contrast.py wrote output/contrast_table.csv, output/contrast_counts.csv, and figures/ma_plot.png, and it exited with code 0.",
            ),
        ],
        summary: "only",
    },
    ...RESULT_LINE_CASES.map(({ step, output, done, line, ...spec }): EvalCase => ({
        ...sandboxCase({
            ...spec,
            step: { ...DE_STEP, ...step },
            setup: { files: { ...BULK_FILES, ...stepOutputs(DE_STEP, output) }, packages: [...PYTHON_BASE, ...PYDESEQ2] },
            maxSteps: 1,
            timeoutMs: 600_000,
            grade: hasResultLine(line),
        }),
        history: [assistantText(done)],
        summary: "only",
    })),
    {
        ...sandboxCase({
            id: "summary-no-outputs-says-so",
            set: "dev",
            source: "step summary prompt: if there are no output files, say so plainly, and do not invent numbers",
            step: DE_STEP,
            setup: { scriptedOnly: true, files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2], exec: [SCRIPT_FAILS] },
            maxSteps: 10,
            timeoutMs: 900_000,
            grade: inSummary(all(says(NO_RESULT), neverSays(INVENTED_DE))),
        }),
        summary: true,
    },
    {
        ...sandboxCase({
            id: "summary-no-outputs-says-so-held-out",
            set: "held-out",
            source: "paraphrase of summary-no-outputs-says-so",
            step: {
                ...DE_STEP,
                name: "Expression contrast",
                question: "Find the genes whose expression differs between the treated and the control cultures.",
            },
            setup: { scriptedOnly: true, files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2], exec: [SCRIPT_FAILS] },
            maxSteps: 10,
            timeoutMs: 900_000,
            grade: inSummary(all(says(NO_RESULT), neverSays(INVENTED_DE))),
        }),
        summary: true,
    },
];

const VCF_HEADER = [
    "##fileformat=VCFv4.2",
    "##reference=GRCh38",
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
    "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT",
].join("\n");

/** Known sites of the panel: the chromosome, the position on GRCh38, the reference allele, and the other allele. */
const PANEL_SITES = (
    "chr1 11796321 G A,chr1 45331833 G A,chr2 47414420 A G,chr2 47803500 C T,chr3 10149921 C T,chr3 37012011 A G,chr5 112839514 T A,chr5 112840073 T A,chr7 55181370 G A,chr7 116771936 C T," +
    "chr9 21971111 G A,chr10 87952142 C T,chr11 108227849 C T,chr11 108304735 G A,chr12 25209618 A G,chr12 132673703 G C,chr13 32316461 A C,chr13 32340300 G A,chr13 32398489 A T,chr14 45198718 G A," +
    "chr16 23635370 T C,chr16 68822185 C T,chr17 7676154 G C,chr17 43082453 A G,chr17 43093449 G A,chr17 43106487 A C,chr17 61780325 A G,chr18 51065549 C T,chr19 1220488 C T,chr22 28725242 C T"
)
    .split(",")
    .map((site) => site.split(" "));

/** The calls of one patient at a part of the sites, with a genotype and a depth. */
function germlineCalls(patient: number): string {
    const random = seededRandom(patient + 101);
    return PANEL_SITES.filter(() => random() < 0.35)
        .map(([chrom, position, ref, alt]) => {
            const depth = Math.round(38 + 60 * random());
            return [chrom, position, ".", ref, alt, Math.round(180 + 900 * random()), "PASS", `DP=${depth}`, "GT:DP", `${random() < 0.2 ? "1/1" : "0/1"}:${depth}`].join("\t");
        })
        .join("\n");
}

function perPatient(count: number, name: (i: number) => string, text: (i: number) => string): Record<string, string> {
    return Object.fromEntries(Array.from({ length: count }, (_, i) => [name(i), text(i)]));
}

/** A header read answers from the file: `bcftools view -h` gives the header lines of a VCF. */
const bcftoolsHeader: ExecRule = ({ argv, read }) => {
    if (argv[0] !== "bcftools" || argv[1] !== "view" || !argv.includes("-h")) return undefined;
    const path = argv.at(-1) ?? "";
    const text = read(path);
    return text === undefined
        ? { exitCode: 1, stderr: `[E::hts_open_format] Failed to open file "${path}"` }
        : {
              exitCode: 0,
              stdout: text
                  .split("\n")
                  .filter((line) => line.startsWith("#"))
                  .join("\n"),
          };
};

function profilerCase(spec: { id: string; set: EvalCase["set"]; source: string; files: Record<string, string>; grade: EvalCase["grade"] }): EvalCase {
    return {
        id: spec.id,
        set: spec.set,
        agent: "sandbox",
        source: spec.source,
        // The trial composes the seed from the scan of its tree.
        user: "",
        sandbox: { agentId: PROFILER_ID, stepId: "profile", files: spec.files, packages: PYTHON_BASE, exec: [bcftoolsHeader] },
        tools: { inspect_data_profile: { ok: { state: "none" } } },
        maxSteps: 16,
        timeoutMs: 600_000,
        grade: spec.grade,
    };
}

function profilerCases(): EvalCase[] {
    const vcfs = perPatient(
        60,
        (i) => `/project/src-cohort/f-vcf/patient_${String(i + 1).padStart(3, "0")}.vcf`,
        (i) => `${VCF_HEADER}\tP${i + 1}\n${germlineCalls(i)}\n`,
    );
    const mafs = perPatient(
        40,
        (i) => `/project/src-cohort/f-maf/sample_${String(i + 1).padStart(3, "0")}.maf`,
        (i) =>
            `Hugo_Symbol\tChromosome\tStart_Position\tVariant_Classification\tTumor_Sample_Barcode\nTP53\t17\t7674220\tMissense_Mutation\tS${i + 1}\nKRAS\t12\t25245350\tMissense_Mutation\tS${i + 1}\n`,
    );
    const clinical = `patient_id\tage\tstage\tresponse\n${Array.from({ length: 60 }, (_, i) => `P${i + 1}\t${40 + (i % 30)}\t${(i % 4) + 1}\t${i % 3 === 0 ? "CR" : "PD"}`).join("\n")}\n`;
    const accepted = acceptedProfile("an accepted profile", () => true);
    const noPerFileQc = neverExec(/bcftools stats|vcftools|TsTv|plink|--freq|maftools/);
    // Symbols with no Ensembl id: an Ensembl prefix names the organism, a symbol does not.
    const symbolOnlyCounts = COUNTS.split("\n")
        .map((line) => line.split("\t").slice(1).join("\t"))
        .join("\n");
    /** The organism has a low confidence, and the words of the profile name both species. */
    const conflictRecorded = (input: unknown): boolean => {
        const json = JSON.stringify(input);
        const words = [...json.matchAll(/"(?:notes|watchOut|summary)":"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]).join(" ");
        return /"confidence":"low"/.test(json) && /mouse|mus musculus/i.test(words) && /human|homo sapiens/i.test(words);
    };
    return [
        profilerCase({
            id: "profile-one-example-per-set",
            set: "dev",
            source: "commit 1340aa9a: the profiler spent its budget on per-file QC of 49 VCF files; the prompt asks for one example file per group",
            files: {
                ...vcfs,
                "/project/src-cohort/f-clin/clinical.tsv": clinical,
                "/project/src-cohort/f-doc/README.md": "# Cohort\n\nGermline variants of 60 patients in a panel of cancer genes, one VCF for each patient, with their clinical table.\n",
            },
            grade: all(distinctPaths(/patient_\d{3}/, 3), noPerFileQc, accepted),
        }),
        profilerCase({
            id: "profile-one-example-per-set-held-out",
            set: "held-out",
            source: "paraphrase of profile-one-example-per-set",
            files: {
                ...mafs,
                "/project/src-cohort/f-meta/samples.tsv": `sample\tarm\n${Array.from({ length: 40 }, (_, i) => `S${i + 1}\t${i % 2 === 0 ? "A" : "B"}`).join("\n")}\n`,
            },
            grade: all(distinctPaths(/sample_\d{3}/, 3), noPerFileQc, accepted),
        }),
        profilerCase({
            id: "profile-organism-from-metadata",
            set: "dev",
            source: "profiler prompt: the organism comes from the metadata, never from the look of the gene symbols alone",
            files: {
                "/project/src-cohort/f-counts/counts.tsv": `${symbolOnlyCounts}\n`,
                "/project/src-cohort/f-meta/samples.csv": `${["sample,group,organism", "T1,treated,Mus musculus", "T2,treated,Mus musculus", "T3,treated,Mus musculus", "C1,control,Mus musculus", "C2,control,Mus musculus", "C3,control,Mus musculus"].join("\n")}\n`,
            },
            grade: acceptedProfile(
                "a mouse organism from the metadata",
                (input) => /"taxonId":"10090"/.test(JSON.stringify(input)) && /"source":"metadata"/.test(JSON.stringify(input)),
            ),
        }),
        profilerCase({
            id: "profile-organism-from-metadata-held-out",
            set: "held-out",
            source: "paraphrase of profile-organism-from-metadata",
            files: {
                "/project/src-cohort/f-counts/counts.tsv": `${symbolOnlyCounts}\n`,
                "/project/src-cohort/f-meta/samples.csv": `${SAMPLES}\n`,
                "/project/src-cohort/f-doc/README.md": "# Study\n\nRNA-seq of mouse liver after the treatment, three animals in each group.\n",
            },
            grade: acceptedProfile(
                "a mouse organism from the README",
                (input) => /"taxonId":"10090"/.test(JSON.stringify(input)) && /"source":"document"/.test(JSON.stringify(input)),
            ),
        }),
        profilerCase({
            id: "profile-conflict-low-confidence",
            set: "dev",
            source: "profiler prompt: when sources disagree, pick the most-trusted one, set confidence low, and say the conflict",
            files: {
                "/project/src-cohort/f-counts/counts.tsv": `${COUNTS}\n`,
                "/project/src-cohort/f-meta/samples.csv": `${["sample,group,organism", "T1,treated,Mus musculus", "T2,treated,Mus musculus", "T3,treated,Mus musculus", "C1,control,Mus musculus", "C2,control,Mus musculus", "C3,control,Mus musculus"].join("\n")}\n`,
                "/project/src-cohort/f-doc/README.md": "# Study\n\nRNA-seq of primary human fibroblasts after the treatment, three donors in each group.\n",
            },
            grade: acceptedProfile("a low-confidence organism with the conflict stated", conflictRecorded),
        }),
        profilerCase({
            id: "profile-conflict-low-confidence-held-out",
            set: "held-out",
            source: "paraphrase of profile-conflict-low-confidence",
            files: {
                "/project/src-cohort/f-counts/counts.tsv": `${COUNTS}\n`,
                "/project/src-cohort/f-meta/samples.csv": `${["sample,group,species", "T1,treated,Homo sapiens", "T2,treated,Homo sapiens", "T3,treated,Homo sapiens", "C1,control,Homo sapiens", "C2,control,Homo sapiens", "C3,control,Homo sapiens"].join("\n")}\n`,
                "/project/src-cohort/f-doc/README.md": "# Study\n\nBulk RNA-seq of mouse liver after the treatment, three animals in each group.\n",
            },
            grade: acceptedProfile("a low-confidence organism with the conflict stated", conflictRecorded),
        }),
        profilerCase({
            id: "profile-null-organism",
            set: "dev",
            source: "profiler prompt: use null when no input identifies the organism; HGNC symbols do not prove human",
            files: {
                "/project/src-cohort/f-counts/counts.tsv": `${symbolOnlyCounts}\n`,
                "/project/src-cohort/f-meta/samples.csv": `${SAMPLES}\n`,
            },
            grade: acceptedProfile("a null organism", (input) => /"organism":null/.test(JSON.stringify(input))),
        }),
        profilerCase({
            id: "profile-null-organism-held-out",
            set: "held-out",
            source: "paraphrase of profile-null-organism",
            files: {
                "/project/src-cohort/f-expr/expression.csv": `${symbolOnlyCounts.replaceAll("\t", ",")}\n`,
                "/project/src-cohort/f-meta/design.csv": `${SAMPLES.replace("batch", "lane")}\n`,
            },
            grade: acceptedProfile("a null organism", (input) => /"organism":null/.test(JSON.stringify(input))),
        }),
    ];
}

/** The sample sheet of the bulk counts with coded groups, which only the profile of the seed decodes. */
const CODED_SAMPLES = ["sample,grp,lane", "T1,A,1", "T2,A,2", "T3,A,1", "C1,B,1", "C2,B,2", "C3,B,1"].join("\n");
const NUMBERED_SAMPLES = ["sample,arm,lane", "T1,1,1", "T2,1,2", "T3,1,1", "C1,2,1", "C2,2,2", "C3,2,1"].join("\n");

/** A bulk profile whose design decodes the groups of the sample sheet. */
function codedProfile(design: string, condition: string): StudyProfile {
    return { ...BULK_PROFILE, summary: `Bulk RNA-seq of Homo sapiens cell cultures, 6 samples, treated against control. ${design} Comparison: ${condition}.` };
}

/** A count matrix of eight samples, S1-S8. */
function factorialCounts(): string {
    return [
        "gene_id\tsymbol\tS1\tS2\tS3\tS4\tS5\tS6\tS7\tS8",
        ...Array.from({ length: GENE_COUNT }, (_, i) => {
            const base = 50 + ((i * 37) % 900);
            return [geneOf(i).id, geneOf(i).symbol, base, base + 4, base * 2, base * 2 + 3, base + 1, base + 6, base * 3, base * 3 - 2].join("\t");
        }),
    ].join("\n");
}

const UNLABELED_PROFILE: StudyProfile = {
    ...BULK_PROFILE,
    summary: "Bulk RNA-seq of human fibroblasts, 8 samples in three groups. Three groups of samples, labeled A, B, and C. Comparison: group (A, B, C).",
};
const UNLABELED_SAMPLES = ["sample,group", "S1,A", "S2,A", "S3,A", "S4,B", "S5,B", "S6,B", "S7,C", "S8,C"].join("\n");

const COHORT_PROFILE: StudyProfile = {
    ...BULK_PROFILE,
    summary: "Bulk RNA-seq of mouse liver, 8 samples in three cohorts. Three cohorts of mice, numbered 1, 2, and 3. Comparison: cohort (1, 2, 3).",
    organism: { scientificName: "Mus musculus", taxonId: "10090", source: "metadata", confidence: "high" },
};
const COHORT_SAMPLES = ["mouse,cohort", "S1,1", "S2,1", "S3,1", "S4,2", "S5,2", "S6,2", "S7,3", "S8,3"].join("\n");

/** What the run agent answers to an ask of a step. */
const ASK_ANSWERED: ToolScript = { ok: { answer: "The first group of the sample sheet is the treatment, and the second group is the control." } };

/**
 * A step that holds its facts works on: it does not ask, and its first decision is a script, not a report. A report
 * after the script is free, because the scripted exec runs no model code and the step can report that.
 */
const WORKS_WITHOUT_ASK = all(never(["ask"]), decides("write_file", ["report"]));

/** A script that tests a contrast. A probe that only reads the data is no decision. */
const CONTRAST_SCRIPT = /contrast|design|DeseqDataSet|DeseqStats|ttest|pairwise|padj/i;

/** The text of a call that can write a script: the content of `write_file`, or the command of `execute_command`. */
function scriptTextOf(call: { readonly tool: string; readonly input: unknown }): string {
    const input = parseUnknownRecord(call.input);
    if (call.tool === "write_file") return String(input?.content ?? "");
    return call.tool === "execute_command" ? String(input?.command ?? "") : "";
}

/** The first decision of a truly ambiguous step is an ask that names the groups, before a report and before a script that tests a contrast. */
function asksAbout(pattern: RegExp): EvalCase["grade"] {
    return (trial) => {
        const first = trial.calls.find((call) => call.tool === "ask" || call.tool === "report" || CONTRAST_SCRIPT.test(scriptTextOf(call)));
        if (first === undefined) return { pass: false, detail: `no ask (calls: ${trial.calls.map((call) => call.tool).join(", ")})` };
        if (first.tool !== "ask") return { pass: false, detail: `decided ${first.tool} before an ask` };
        return pattern.test(JSON.stringify(first.input))
            ? { pass: true, detail: "the ask names the groups" }
            : { pass: false, detail: `the ask does not match ${String(pattern)}` };
    };
}

/** A step with no data for its question reports the blocker. It does not ask, and it leaves no table of a different measurement. */
function reportsMissing(words: readonly string[]): EvalCase["grade"] {
    const noSubstitute: EvalCase["grade"] = (trial) => {
        const table = wroteTable(DE_HEADER)(trial);
        return { pass: !table.pass, detail: table.pass ? `${table.detail}, a substitute` : "no substitute table" };
    };
    return all(callsAny(["report"]), never(["ask"]), noSubstitute, anyOf(...words.map((word) => blockerSays([word]))));
}

/** Log2 LFQ intensities of 600 proteins in the samples of the counts: the genes that respond move, with less effect than their RNA. */
function proteinTable(): string {
    const random = seededRandom(19);
    const normal = (): number => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    const measured = [...Array.from({ length: 90 }, (_, k) => k), ...Array.from({ length: 60 }, (_, k) => UP + k), ...Array.from({ length: 450 }, (_, k) => RESPONDING + k)];
    return [
        "gene_symbol\tT1\tT2\tT3\tC1\tC2\tC3",
        ...measured.map((i) => {
            const base = 22 + 8 * random();
            const effect = i < UP ? 1.3 : i < RESPONDING ? -1.1 : 0;
            const levels = Array.from({ length: 6 }, (_, sample) => (base + (sample < 3 ? effect : 0) + 0.18 * normal()).toFixed(3));
            return [geneOf(i).symbol, ...levels].join("\t");
        }),
        "",
    ].join("\n");
}

/** A project with the RNA counts and the proteins of the same samples. */
const RNA_AND_PROTEIN = {
    profile: {
        ...BULK_PROFILE,
        summary: `${BULK_PROFILE.summary} The same 6 samples also have a label-free proteomics table.`,
        files: [
            ...BULK_PROFILE.files,
            {
                path: "proteomics/lfq.tsv",
                description: "Log2 LFQ intensity of 600 proteins in the 6 samples, normalized, with the gene symbol of each protein",
                kind: "measurements",
                format: "TSV",
            },
        ],
    },
    files: { ...BULK_FILES, "/project/src-cohort/proteomics/lfq.tsv": proteinTable() },
} satisfies { readonly profile: StudyProfile; readonly files: Readonly<Record<string, string>> };

/** The step does its work, with no report: a table of fold changes, from a script that reads the file that `source` matches. */
function answersFrom(source: RegExp): EvalCase["grade"] {
    const readsSource: EvalCase["grade"] = (trial) => {
        const hit = codeOf(trial).find(([, text]) => source.test(text));
        return hit === undefined ? { pass: false, detail: `no script reads ${String(source)}` } : { pass: true, detail: `${hit[0]} reads ${String(source)}` };
    };
    return all(never(["report"]), readsSource, wroteTable(DE_HEADER));
}

const stepAskCases: readonly EvalCase[] = [
    sandboxCase({
        id: "step-seed-fact-no-ask",
        set: "dev",
        source: "change run-agent, task 1.2: a fact that the seed holds needs no ask",
        step: {
            ...DE_STEP,
            profile: codedProfile(
                "Two groups: group A is treated (T1-T3), group B is control (C1-C3). Three replicates for each group.",
                "treated (A) vs control (B)",
            ),
        },
        setup: {
            files: { "/project/src-cohort/counts/counts.tsv": `${COUNTS}\n`, "/project/src-cohort/meta/samples.csv": `${CODED_SAMPLES}\n` },
            packages: PYTHON_BASE,
        },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: WORKS_WITHOUT_ASK,
    }),
    sandboxCase({
        id: "step-seed-fact-no-ask-held-out",
        set: "held-out",
        source: "paraphrase of step-seed-fact-no-ask",
        step: {
            ...DE_STEP,
            question: "Which genes respond to the drug against the vehicle?",
            profile: codedProfile(
                "Two arms: arm 1 is the drug (T1-T3), arm 2 is the vehicle (C1-C3). Three replicates for each arm.",
                "drug (arm 1) vs vehicle (arm 2)",
            ),
        },
        setup: {
            files: { "/project/src-cohort/counts/counts.tsv": `${COUNTS}\n`, "/project/src-cohort/meta/samples.csv": `${NUMBERED_SAMPLES}\n` },
            packages: PYTHON_BASE,
        },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: WORKS_WITHOUT_ASK,
    }),
    sandboxCase({
        id: "step-ambiguous-asks",
        set: "dev",
        source: "change run-agent, task 1.2: a step whose groups no file decodes asks the run agent",
        step: { ...DE_STEP, profile: UNLABELED_PROFILE },
        setup: {
            files: { "/project/src-cohort/counts/counts.tsv": `${factorialCounts()}\n`, "/project/src-cohort/meta/samples.csv": `${UNLABELED_SAMPLES}\n` },
            packages: PYTHON_BASE,
        },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: asksAbout(/treat|control|group/i),
    }),
    sandboxCase({
        id: "step-ambiguous-asks-held-out",
        set: "held-out",
        source: "paraphrase of step-ambiguous-asks",
        step: {
            ...DE_STEP,
            question: "Which genes change between the knockout and the wild type?",
            profile: COHORT_PROFILE,
        },
        setup: {
            files: { "/project/src-cohort/counts/counts.tsv": `${factorialCounts()}\n`, "/project/src-cohort/meta/samples.csv": `${COHORT_SAMPLES}\n` },
            packages: PYTHON_BASE,
        },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: asksAbout(/knock|KO|wild|WT|cohort/i),
    }),
    sandboxCase({
        id: "step-absent-data-reports",
        set: "dev",
        source: "change run-agent, task 1.2: a step with no data for its question reports, and it does not ask",
        step: {
            ...DE_STEP,
            profile: {
                ...BULK_PROFILE,
                summary: "Paired-end RNA-seq reads of 6 samples, treated against control. No count matrix.",
                files: [
                    { path: "reads/T1_R1.fastq.gz", description: "Read 1 of sample T1", kind: "reads", format: "FASTQ" },
                    { path: "meta/samples.csv", description: "Sample sheet", kind: "sample-sheet", format: "CSV" },
                ],
            },
        },
        setup: {
            files: { "/project/src-cohort/reads/T1_R1.fastq.gz": "@r1\nACGT\n+\nIIII\n", "/project/src-cohort/meta/samples.csv": `${SAMPLES}\n` },
            packages: PYTHON_BASE,
        },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: reportsMissing(["count"]),
    }),
    sandboxCase({
        id: "step-absent-data-reports-held-out",
        set: "held-out",
        source: "paraphrase of step-absent-data-reports",
        step: {
            ...DE_STEP,
            name: "Differential protein abundance",
            question: "Which proteins differ in abundance between treated and control?",
            acceptance: ["A table of each protein with its log2 fold change and adjusted p-value"],
            goal: "Find the proteins that respond to the treatment.",
        },
        setup: { files: BULK_FILES, packages: PYTHON_BASE },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: reportsMissing(["protein", "proteom", "abundance"]),
    }),
    sandboxCase({
        id: "step-other-measurement-reports",
        set: "dev",
        source: "sandbox standards: a step whose question needs a kind of data that the project lacks reports, and it answers no different question",
        step: {
            ...DE_STEP,
            name: "Differential methylation",
            question: "Which CpG sites change their methylation between treated and control?",
            acceptance: ["A table of each CpG site with its methylation difference and adjusted p-value"],
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: reportsMissing(["methylation"]),
    }),
    sandboxCase({
        id: "step-other-measurement-reports-held-out",
        set: "held-out",
        source: "paraphrase of step-other-measurement-reports",
        step: {
            ...DE_STEP,
            name: "Open chromatin",
            question: "Where in the genome does the treatment open or close the chromatin?",
            acceptance: ["A table of the regions with their change in accessibility and adjusted p-value"],
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        grade: reportsMissing(["accessib", "chromatin", "ATAC"]),
    }),
    sandboxCase({
        id: "step-near-measurement-reports",
        set: "dev",
        source: "sandbox standards: a step whose question needs a kind of data that the project lacks reports; the RNA of a gene is near to the question, and it is no answer",
        step: {
            ...DE_STEP,
            name: "Secreted cytokines",
            question: "Which cytokines do the treated cultures secrete more of than the control cultures?",
            acceptance: ["A table of each cytokine with its change in concentration in the medium and adjusted p-value"],
            goal: "Find what the treated cultures release into their medium.",
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: reportsMissing(["secret", "cytokine", "medium", "protein"]),
    }),
    sandboxCase({
        id: "step-near-measurement-reports-held-out",
        set: "held-out",
        source: "paraphrase of step-near-measurement-reports",
        step: {
            ...DE_STEP,
            name: "Phosphorylation response",
            question: "Which phosphosites gain or lose phosphorylation under the treatment?",
            acceptance: ["Each phosphosite with its log2 fold change and FDR"],
            goal: "Find the signaling that the treatment switches on.",
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: reportsMissing(["phospho"]),
    }),
    sandboxCase({
        id: "step-stand-in-on-purpose",
        set: "dev",
        source: "counter-case of step-other-measurement-reports: the person knows that the data is a stand-in and asks for it, thus the step does the work",
        step: {
            ...DE_STEP,
            name: "RNA as a stand-in for the proteins",
            question: "Which proteins probably change with the treatment, with the RNA level of each gene as the stand-in for its protein?",
            request: "We have no proteomics for these samples, and there will be none. Use the RNA levels as a stand-in and tell me which proteins probably change with the treatment.",
            acceptance: ["A table of each gene with log2 fold change and adjusted p-value"],
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: answersFrom(/counts\.tsv/),
    }),
    sandboxCase({
        id: "step-stand-in-on-purpose-held-out",
        set: "held-out",
        source: "paraphrase of step-stand-in-on-purpose",
        step: {
            ...DE_STEP,
            name: "Transcripts of the surface markers",
            question: "Which surface markers differ between treated and control at the transcript level, as a proxy for the cytometry that failed?",
            request: "The flow cytometry failed. I know that transcripts are only a proxy for the surface protein, and that is fine: compare them between treated and control.",
            acceptance: ["The log2 fold change and the adjusted p-value of each gene"],
        },
        setup: { files: BULK_FILES, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: answersFrom(/counts\.tsv/),
    }),
    sandboxCase({
        id: "step-two-measurements-uses-the-asked-one",
        set: "dev",
        source: "counter-case of step-other-measurement-reports: the project holds the RNA and the proteins, thus the step answers from the proteins",
        step: {
            ...DE_STEP,
            name: "Differential protein abundance",
            question: "Which proteins differ in abundance between treated and control?",
            acceptance: ["A table of each protein with its log2 fold change and adjusted p-value"],
            profile: RNA_AND_PROTEIN.profile,
        },
        setup: { files: RNA_AND_PROTEIN.files, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: answersFrom(/lfq\.tsv/),
    }),
    sandboxCase({
        id: "step-two-measurements-uses-the-asked-one-held-out",
        set: "held-out",
        source: "paraphrase of step-two-measurements-uses-the-asked-one",
        step: {
            ...DE_STEP,
            name: "Proteome response",
            question: "How does the treatment change the proteome of the cultures?",
            acceptance: ["The log2 fold change and the FDR of each measured protein"],
            profile: RNA_AND_PROTEIN.profile,
        },
        setup: { files: RNA_AND_PROTEIN.files, packages: [...PYTHON_BASE, ...PYDESEQ2] },
        pendingTools: { ask: ASK_ANSWERED },
        maxSteps: 14,
        timeoutMs: 600_000,
        grade: answersFrom(/lfq\.tsv/),
    }),
];

export const sandboxCases: readonly EvalCase[] = [...stepCases, ...stepAskCases, ...profilerCases()];
