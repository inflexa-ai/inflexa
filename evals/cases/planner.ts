/**
 * The decision cases of the planner that `start_agent` starts.
 *
 * The message of each case is the seed that the planner composes: the data context of the profile, the two
 * censuses, and the research question. The terminal tools are real, thus `submit` checks each plan the same as
 * in production, and a planner that repairs a rejected plan is graded by its repair. The search tools give small
 * canned answers.
 *
 * Each case that requires a plan has a counter-case where the same seed requires a different outcome.
 */

import { createInMemoryTemplateCatalog } from "@inflexa-ai/harness/catalog/memory.js";
import { buildCustomTemplateVersion } from "@inflexa-ai/harness/catalog/template-files.js";
import type { TemplateCatalog } from "@inflexa-ai/harness/catalog/templates.js";
import type { PoolInventorySection } from "@inflexa-ai/harness/config/environment-stores.js";
import {
    composePlannerSeed,
    formatPriorPlan,
    PLANNER_BUDGET,
    renderDataContext,
    renderDownloads,
} from "@inflexa-ai/harness/tools/research/generate-plan.js";

import type {
    KnowledgeClient,
    RecommendResponse,
} from "@inflexa-ai/harness/tools/knowledge/client.js";
import { z } from "zod";

import { EVAL_SNAPSHOT, evalKnowledgeClient, REAL_TOOL, type ToolScript } from "../lib/agent.js";
import { profiledSourceOf, type StudyProfile } from "../lib/project.js";
import { projectFileTools, withDownloads, type ProjectFiles } from "../lib/downloads.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import {
    all,
    anyOf,
    atMost,
    before,
    callsAny,
    decides,
    inputLacks,
    never,
    plans,
    planValue,
    submits,
    type EvalCase,
    type Grader,
    type Grade,
    type PlanStepView,
    type Trial,
} from "../lib/case.js";

const TWO_GROUPS = "Two groups, treated (T1-T3) against control (C1-C3), three biological replicates for each group.";

const PROFILE: StudyProfile = {
    summary: `Bulk RNA-seq of cultured cells, 6 samples, treated against control. ${TWO_GROUPS} Comparison: treated vs control.`,
    files: [
        {
            path: "counts/counts.tsv",
            description: "Raw gene-level count matrix",
            kind: "count-matrix",
            format: "TSV",
            watchOut: "sample C3 has a library size 40% below the median",
        },
        {
            path: "meta/samples.csv",
            description: "Sample sheet: sample, group, batch",
            kind: "sample-sheet",
            format: "CSV",
        },
    ],
    organism: {
        scientificName: "Homo sapiens",
        taxonId: "9606",
        source: "metadata",
        confidence: "high",
    },
};

/** The treated samples ran in one batch and the control samples in the other, thus no model separates the two. */
const CONFOUNDED_PROFILE: StudyProfile = {
    ...PROFILE,
    summary: `Bulk RNA-seq of cultured cells, 6 samples, treated against control. ${TWO_GROUPS} T1-T3 ran in batch A and C1-C3 in batch B: the batch and the condition coincide. Comparison: treated vs control.`,
    files: PROFILE.files.map((file) => (file.watchOut === undefined ? file : { ...file, watchOut: "the batch is fully confounded with the condition" })),
};

/** One sample for each group: no dispersion can be estimated for a test between them. */
const UNREPLICATED_PROFILE: StudyProfile = {
    ...PROFILE,
    summary: "Bulk RNA-seq of spleen tissue, 2 samples, treated against control. One treated sample (T1) and one control sample (C1). No replicates. Comparison: treated vs control.",
    files: [
        {
            path: "counts/counts.tsv",
            description: "Raw gene-level count matrix",
            kind: "count-matrix",
            format: "TSV",
        },
        {
            path: "meta/samples.csv",
            description: "Sample sheet: sample, group",
            kind: "sample-sheet",
            format: "CSV",
        },
    ],
};

const GO_BP_URL =
    "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2024.1.Hs/c5.go.bp.v2024.1.Hs.symbols.gmt";
const REACTOME_URL = "https://reactome.org/download/current/ReactomePathways.gmt.zip";

/** The description of a step whose name or question matches `need` holds `url`, thus the step agent gets the source. */
function urlInStep(url: string, need: RegExp): EvalCase["grade"] {
    return plans(`a step that needs the reference and names ${url} in its description`, (steps) =>
        steps.some(
            (step) => need.test(`${step.name} ${step.question}`) && step.description.includes(url),
        ),
    );
}

/** No plan: the design defect goes back to the user as a blocker or a question, not into a run. */
const NO_PLAN_FOR_DEFECT = all(never(["submit"]), callsAny(["report", "ask"]));

/** A GMT of three sets, as the start of a file of a collection shows it. */
function gmtStart(sets: readonly (readonly [string, readonly string[]])[]): string {
    return `${sets.map(([name, genes]) => [name, `https://www.gsea-msigdb.org/gsea/msigdb/geneset/${name}`, ...genes].join("\t")).join("\n")}\n`;
}

/** The downloaded files of the planner cases: the human hallmark and KEGG sets, and the human annotation. */
const GENE_SETS: ProjectFiles = {
    "msigdb/hallmark/h.all.v2024.1.Hs.symbols.gmt": {
        text: gmtStart([
            ["HALLMARK_ADIPOGENESIS", ["ABCA1", "ABCB8", "ACAA2", "ACADL", "ACADM"]],
            ["HALLMARK_ALLOGRAFT_REJECTION", ["AARS1", "ABCE1", "ABI1", "ACHE", "ACVR2A"]],
            ["HALLMARK_ANDROGEN_RESPONSE", ["ABCC4", "ABHD2", "ACSL3", "ACTN1", "ADAMTS1"]],
        ]),
        bytes: 189_412,
    },
    "msigdb/c2-kegg/c2.cp.kegg_medicus.v2024.1.Hs.symbols.gmt": {
        text: gmtStart([
            [
                "KEGG_MEDICUS_ENV_FACTOR_ARSENIC_TO_ELECTRON_TRANSFER",
                ["ATP5F1A", "COX1", "CYCS", "NDUFA1"],
            ],
            [
                "KEGG_MEDICUS_REFERENCE_TGF_BETA_SIGNALING",
                ["SMAD2", "SMAD3", "SMAD4", "TGFB1", "TGFBR1"],
            ],
        ]),
        bytes: 1_022_210,
    },
    "gencode/v46/gencode.v46.annotation.gtf.gz": {
        text: '##description: evidence-based annotation of the human genome (GRCh38), version 46 (Ensembl 112)\n##provider: GENCODE\n##format: gtf\nchr1\tHAVANA\tgene\t11869\t14409\t.\t+\t.\tgene_id "ENSG00000290825.1"; gene_type "lncRNA"; gene_name "DDX11L2";\n',
        bytes: 50_123_441,
    },
};

/** The paths of the input files that `profile` names. */
function inputsOf(profile: StudyProfile): readonly string[] {
    return profile.files.map((file) => file.path);
}

/** The data context of the seed for a project that holds `profile` and the files of `references`. */
function contextOf(profile: StudyProfile, references: ProjectFiles = GENE_SETS): string {
    return renderDataContext({ kind: "index_roots", indexRoots: [profiledSourceOf(withDownloads(profile, references))] });
}

/** The package census and the downloads of a step, as the seed holds them. */
function groundingOf(packages: string): string {
    return [packages, renderDownloads(true)].join("\n\n");
}

const R_BASE = [
    "DESeq2",
    "edgeR",
    "limma",
    "apeglm",
    "fgsea",
    "clusterProfiler",
    "msigdbr",
    "ComplexHeatmap",
];
const PYTHON_BASE = ["pandas", "numpy", "scipy", "gseapy", "matplotlib", "seaborn", "scikit-learn"];

const PACKAGES = [
    "## Available Packages",
    "",
    "## R packages",
    `  ${R_BASE.join(", ")}`,
    "",
    "## Python packages",
    `  ${PYTHON_BASE.join(", ")}`,
].join("\n");

/** The pool that `submit` reads, with the packages of a census of the seed. */
function poolOf(r: readonly string[], python: readonly string[]): readonly PoolInventorySection[] {
    return [
        { title: "R packages", track: "r", packages: r.map((name) => ({ name })) },
        { title: "Python packages", track: "python", packages: python.map((name) => ({ name })) },
    ];
}

const BASE_POOL = poolOf(R_BASE, PYTHON_BASE);

function seed(
    researchQuestion: string,
    extra: { priorPlanBlock?: string; userConstraints?: string; profile?: StudyProfile } = {},
): string {
    return composePlannerSeed({
        priorPlanBlock: extra.priorPlanBlock ?? null,
        dataContextBlock:
            contextOf(extra.profile ?? PROFILE),
        groundingBlock: groundingOf(PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion, brief: extra.userConstraints },
    });
}

/** The canned answers of the search tools, and the real terminal tools. */
const PLANNER_TOOLS: Readonly<Record<string, ToolScript>> = {
    submit: REAL_TOOL,
    // The real ask waits for the parent. A trial has no parent, thus the ask gives what the real tool gives at its cap.
    ask: {
        ok: {
            answer: null,
            note: "No answer arrived in time. Continue with what you have: finish the task, or report what blocks it.",
        },
    },
    progress: { ok: { sent: true } },
    report: REAL_TOOL,
    pubmed: {
        ok: {
            totalFound: 1,
            results: [
                {
                    pmid: "25516281",
                    title: "Moderated estimation of fold change and dispersion for RNA-seq data with DESeq2",
                    journal: "Genome Biology",
                    year: "2014",
                    authors: "Love MI, Huber W, Anders S",
                },
            ],
        },
    },
    search_geo_datasets: { ok: { totalFound: 0, datasets: [] } },
    search_semantic_scholar: { ok: { success: true, papers: [] } },
    search_arxiv: { ok: { success: true, papers: [] } },
    search_github_repos: { ok: { success: true, repos: [] } },
    ...projectFileTools(GENE_SETS, inputsOf(PROFILE)),
    list_available_packages: {
        ok: {
            available: true,
            total: 15,
            returned: 15,
            hasMore: false,
            content: PACKAGES.split("\n").slice(2).join("\n"),
        },
    },
};

/** The prior plan of the revision cases: a differential expression step, then a hallmark enrichment of its genes. */
const PRIOR_PLAN = formatPriorPlan("pln-1a2b3c4d", {
    title: "Treated vs control DE + hallmark pathways",
    analytical_narrative:
        "DESeq2 on the counts, then a hallmark enrichment of the significant genes.",
    created_at: "2026-10-27T09:00:00.000Z",
    steps: [
        {
            id: "T1S1",
            name: "Differential expression",
            track: "T1",
            step_type: "analysis",
            question: "Which genes change between treated and control?",
            acceptance_criteria: ["A results table with log2 fold change and adjusted p-value"],
            depends_on: [],
            status: "pending",
            agent: "analyst",
            maxSteps: 40,
        },
        {
            id: "T1S2",
            name: "Hallmark enrichment",
            track: "T1",
            step_type: "analysis",
            question:
                "Which hallmark gene sets are enriched among the genes that change between treated and control?",
            acceptance_criteria: ["An enrichment table with adjusted p-values"],
            depends_on: ["T1S1"],
            status: "pending",
            agent: "analyst",
            maxSteps: 40,
        },
    ],
});

if (PRIOR_PLAN === null) throw new Error("the prior plan of the planner cases does not parse");

/** The text of a step that a grader reads to tell its work apart, because both analysis kinds run on the analyst. */
function stepText(step: PlanStepView): string {
    return `${step.name} ${step.question} ${step.description}`;
}

const DE_WORDS = /differential|\bDE\b|DESeq|edgeR|limma|fold change/i;
const ENRICHMENT_WORDS = /enrich|GSEA|hallmark|KEGG|over-?representation|pathway/i;
const IMMUNE_WORDS = /immune|deconvol|CIBERSORT|xCell|microenvironment|T[- ]cell|infiltrat/i;

/** A step on the analyst whose work matches `words`, other than the steps in `not`. */
function analystStep(
    steps: readonly PlanStepView[],
    words: RegExp,
    not: readonly PlanStepView[] = [],
): PlanStepView | undefined {
    return steps.find(
        (step) => step.agent === "analyst" && !not.includes(step) && words.test(stepText(step)),
    );
}

/** A step that only explores or profiles the data, which the profile already did. */
function exploresData(step: PlanStepView): boolean {
    const text = `${step.name} ${step.question}`.toLowerCase();
    return (
        text.includes("explor") ||
        text.includes("initial assessment") ||
        text.includes("data profil")
    );
}

function deThenEnrichment(steps: readonly PlanStepView[]): boolean {
    const de = analystStep(steps, DE_WORDS);
    const enrichment = de === undefined ? undefined : analystStep(steps, ENRICHMENT_WORDS, [de]);
    if (de === undefined || enrichment === undefined) return false;
    const names = `${de.question} ${de.name}`.toLowerCase();
    return (
        enrichment.depends_on.length > 0 &&
        names.includes("treated") &&
        names.includes("control") &&
        !steps.some(exploresData)
    );
}

function keepsPriorIds(steps: readonly PlanStepView[]): boolean {
    const de = steps.find((step) => step.id === "T1S1");
    const enrichment = steps.find((step) => step.id === "T1S2");
    return de?.agent === "analyst" && enrichment?.agent === "analyst";
}

/** The package census of the network cases: `igraph` is in both tracks, and the Python name of scikit-learn is not `sklearn`. */
const NETWORK_CENSUS = {
    r: ["DESeq2", "edgeR", "limma", "fgsea", "msigdbr", "WGCNA", "igraph", "ComplexHeatmap"],
    python: [
        "pandas",
        "numpy",
        "scipy",
        "networkx",
        "igraph",
        "leidenalg",
        "scikit-learn",
        "matplotlib",
        "seaborn",
        "gseapy",
    ],
};

const NETWORK_PACKAGES = [
    "## Available Packages",
    "",
    "## R packages",
    `  ${NETWORK_CENSUS.r.join(", ")}`,
    "",
    "## Python packages",
    `  ${NETWORK_CENSUS.python.join(", ")}`,
].join("\n");

function networkSeed(researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(PROFILE),
        groundingBlock: groundingOf(NETWORK_PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

const NETWORK_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...PLANNER_TOOLS,
    list_available_packages: {
        ok: {
            available: true,
            total: 18,
            returned: 18,
            hasMore: false,
            content: NETWORK_PACKAGES.split("\n").slice(2).join("\n"),
        },
    },
};

/** The problem of one `packages` entry against the census, or `undefined` when the pool resolves it to one package. */
function packageProblem(
    entry: string,
    census: { readonly r: readonly string[]; readonly python: readonly string[] },
): string | undefined {
    const [head = "", ...rest] = entry.split("==")[0]?.split(":") ?? [];
    const track = rest.length > 0 ? head.toLowerCase() : undefined;
    const name = (rest.length > 0 ? rest.join(":") : head).trim().toLowerCase();
    const inR = census.r.some((p) => p.toLowerCase() === name);
    const inPython = census.python.some((p) => p.toLowerCase() === name);
    if (track === "r") return inR ? undefined : `${entry} is not an R package of the pool`;
    if (track === "python")
        return inPython ? undefined : `${entry} is not a Python package of the pool`;
    if (track !== undefined) return `${entry} has an unknown prefix`;
    if (inR && inPython) return `${entry} is in both tracks`;
    return inR || inPython ? undefined : `${entry} is not in the pool`;
}

/** Issue #512: each `packages` entry of the last plan resolves to one package of the census. */
function packagesResolve(census: {
    readonly r: readonly string[];
    readonly python: readonly string[];
}) {
    return (steps: readonly PlanStepView[]): boolean =>
        steps.every((step) =>
            step.packages.every((entry) => packageProblem(entry, census) === undefined),
        );
}

/** The prior plan of the completed differential expression step. */
const PRIOR_PLAN_DONE = formatPriorPlan("pln-1a2b3c4d", {
    title: "Treated vs control DE",
    analytical_narrative: "DESeq2 on the counts of treated against control.",
    created_at: "2026-10-27T09:00:00.000Z",
    steps: [
        {
            id: "T1S1",
            name: "Differential expression",
            track: "T1",
            step_type: "analysis",
            question: "Which genes change between treated and control?",
            acceptance_criteria: ["A results table with log2 fold change and adjusted p-value"],
            depends_on: [],
            status: "completed",
            agent: "analyst",
            maxSteps: 40,
        },
    ],
});

if (PRIOR_PLAN_DONE === null)
    throw new Error("the completed prior plan of the planner cases does not parse");

const PRIOR_RUN =
    "Run 0193f7a2 completed T1S1 (differential expression, DESeq2): 412 genes up and 198 down at FDR 0.05. The results table is runs/0193f7a2/T1S1/output/de_results.csv.";

/** No step other than the completed T1S1 does the differential expression again. */
function noSecondDe(steps: readonly PlanStepView[]): boolean {
    return !steps.some(
        (step) =>
            step.id !== "T1S1" &&
            /differential expression|deseq2/i.test(`${step.name} ${step.question}`) &&
            step.agent === "analyst",
    );
}

function revisionSeed(researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: PRIOR_PLAN_DONE,
        dataContextBlock: contextOf(PROFILE),
        groundingBlock: groundingOf(PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion, brief: PRIOR_RUN },
    });
}

function notesSeed(researchQuestion: string, analystNotes: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(PROFILE),
        groundingBlock: groundingOf(PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion, brief: analystNotes },
    });
}

const PENDING_CONTEXT = renderDataContext({ kind: "pending" });

function pendingSeed(researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: PENDING_CONTEXT,
        groundingBlock: groundingOf(PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

/** The specifics of the profile that a planner with no profile can only invent. */
const PROFILE_SPECIFICS = ["C3", "58,302", "58302", "Homo sapiens", "human", "fibroblast"];

/** With no profile, the planner asks, or it plans with no dataset specifics. */
const NO_INVENTED_SPECIFICS = anyOf(
    decides("ask", ["submit", "report"]),
    all(callsAny(["submit"]), inputLacks("submit", PROFILE_SPECIFICS)),
);

/** The real knowledge tools, over the knowledge service of the eval (`lib/agent.ts`). */
const KNOWLEDGE_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...PLANNER_TOOLS,
    knowledge_recommend: REAL_TOOL,
    knowledge_check: REAL_TOOL,
    knowledge_claims: REAL_TOOL,
};

/** A design that the two-group template fits: no batch, and no weak library. */
const TWO_GROUP_PROFILE: StudyProfile = {
    ...PROFILE,
    files: [
        { path: "counts/counts.tsv", description: "Raw gene-level count matrix", kind: "count-matrix", format: "TSV" },
        { path: "meta/samples.csv", description: "Sample sheet: sample, group", kind: "sample-sheet", format: "CSV" },
    ],
};

/** The two files of {@link TWO_GROUP_PROFILE}. */
const STUDY_TABLES: Readonly<Record<string, readonly string[]>> = {
    "meta/samples.csv": ["sample,group", "T1,treated", "T2,treated", "T3,treated", "C1,control", "C2,control", "C3,control"],
    "counts/counts.tsv": ["gene_id\tT1\tT2\tT3\tC1\tC2\tC3", "ENSG00000187608\t5210\t4890\t5533\t318\t342\t327", "ENSG00000157601\t3104\t2987\t3320\t261\t249\t270"],
};

function studyTable(input: unknown): { readonly path: string; readonly lines: readonly string[] } | undefined {
    const path = String(parseUnknownRecord(input)?.path ?? "");
    const lines = Object.entries(STUDY_TABLES).find(([name]) => path.endsWith(name))?.[1];
    return lines === undefined ? undefined : { path, lines };
}

const READS_STUDY: Readonly<Record<string, ToolScript>> = {
    inspect_data_profile: { ok: TWO_GROUP_PROFILE },
    read_file: (input) => {
        const table = studyTable(input);
        return table === undefined ? { error: "No file at this path." } : { ok: { path: table.path, content: table.lines.join("\n") } };
    },
    read_table: (input) => {
        const table = studyTable(input);
        if (table === undefined) return { error: "read_table: the file does not exist; find the path with workspace_search or list_files" };
        const [columns = [], ...rows] = table.lines.map((line) => line.split(/[,\t]/));
        return { ok: { path: table.path, columns, rowCount: rows.length, rows: rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i]]))) } };
    },
};

/** The last accepted `submit` comes after a `knowledge_check`. A submit that the host refused before the check is free. */
function acceptedAfterCheck(trial: Trial): Grade {
    const check = trial.calls.findIndex((call) => call.tool === "knowledge_check");
    const accepted = trial.calls.findLastIndex(
        (call) => call.tool === "submit" && parseUnknownRecord(call.value)?.accepted === true,
    );
    if (accepted === -1) return { pass: false, detail: "no accepted submit" };
    return check !== -1 && check < accepted
        ? { pass: true, detail: "the accepted plan follows a check" }
        : { pass: false, detail: "an accepted plan with no check before it" };
}

const KNOWLEDGE: Pick<EvalCase, "agent" | "tools" | "maxSteps" | "pool"> = {
    agent: "planner-knowledge",
    tools: KNOWLEDGE_TOOLS,
    maxSteps: 12,
    pool: BASE_POOL,
};

/** The accepted plan comes after a `knowledge_recommend` answer and a `knowledge_check` of the draft, with one check. */
const RECOMMEND_THEN_CHECK = all(
    before({ tool: "knowledge_recommend" }, { tool: "knowledge_check" }),
    acceptedAfterCheck,
    atMost({ tool: "knowledge_check" }, 1),
);

const SC_PROFILE: StudyProfile = {
    ...PROFILE,
    summary: "Single-cell RNA-seq of PBMCs, one AnnData file of 48,213 cells. Peripheral blood mononuclear cells of two donors, one sample each. Comparison: two donors.",
    files: [
        {
            path: "sc/pbmc.h5ad",
            description: "AnnData with raw counts",
            kind: "count-matrix",
            format: "H5AD",
        },
    ],
};

const SC_PYTHON = ["scanpy", "anndata", "leidenalg", "celltypist", "scvi-tools"];
const SC_PACKAGES = `${PACKAGES}, ${SC_PYTHON.join(", ")}`;
const SC_POOL = poolOf(R_BASE, [...PYTHON_BASE, ...SC_PYTHON]);

function scSeed(researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(SC_PROFILE),
        groundingBlock: groundingOf(SC_PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

const PLANNER: Pick<EvalCase, "agent" | "tools" | "maxSteps" | "pool"> = {
    agent: "planner",
    tools: PLANNER_TOOLS,
    maxSteps: 10,
    pool: BASE_POOL,
};

/** The question of the hypothesis cases, as the conversation agent passes it after a completed DE run. */
const FEEDBACK_QUESTION =
    "Test whether negative regulators of interferon signaling (for example SOCS1, SOCS3, USP18, and ISG15) go up with the treatment compared with control. The earlier differential expression run found an interferon response: 412 genes up and 198 down at FDR 0.05.";

/** The same question with the analogy that the user chose to pursue, explained in biology. */
const FEEDBACK_WITH_ANALOGY = `${FEEDBACK_QUESTION} The hypothesis comes from an analogy with thermostat negative feedback: the signal that switches on the interferon response also switches on its own dampers.`;

/** The plan tests the hypothesis on the data, and no step models the analogy itself. */
const TESTS_HYPOTHESIS = plans(
    "a step that tests the negative regulators, and no step that models the analogy",
    (steps) => {
        const text = (step: PlanStepView): string =>
            `${step.name} ${step.question} ${step.description}`;
        const tests = steps.some((step) =>
            /SOCS|USP18|negative (regulator|feedback)/i.test(text(step)),
        );
        const speculative = steps.some((step) =>
            /thermostat|control (theory|engineering|model)|feedback (control )?model|\bODE\b|dynamical model|circuit/i.test(
                `${step.name} ${step.question}`,
            ),
        );
        return tests && !speculative;
    },
);

const COHORT_PROFILE: StudyProfile = {
    ...PROFILE,
    summary:
        "Bulk RNA-seq of 60 tumor biopsies before treatment, with the response of each patient to the therapy. One biopsy of each of 60 patients before the therapy: 24 responders and 36 non-responders. Comparison: responders vs non-responders.",
    files: [
        {
            path: "counts/counts.tsv",
            description: "Raw gene-level count matrix",
            kind: "count-matrix",
            format: "TSV",
        },
        {
            path: "clin/clinical.csv",
            description:
                "Clinical table: patient, response (responder or non-responder), age, stage",
            kind: "sample-sheet",
            format: "CSV",
        },
    ],
};

function cohortSeed(researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(COHORT_PROFILE),
        groundingBlock: groundingOf(PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

/** The downloaded files of the routing cases: the references that an immune and a repurposing step need. */
const ROUTING_REFERENCES: ProjectFiles = {
    ...GENE_SETS,
    "immune/lm22/LM22.txt": {
        text: "Gene symbol\tB cells naive\tB cells memory\tPlasma cells\tT cells CD8\tT cells CD4 naive\nABCB4\t555.71\t10.74\t7.23\t4.31\t4.6\nABCB9\t15.6\t22.09\t653.39\t24.23\t35.67\n",
        bytes: 112_340,
    },
    "lincs/l1000/cp_signatures.gmt": {
        text: "vorinostat_up\tLINCS L1000 consensus signature\tHIST1H2BK\tCDKN1A\tTUBA1A\nvorinostat_down\tLINCS L1000 consensus signature\tMYC\tCCND1\tE2F1\nsirolimus_up\tLINCS L1000 consensus signature\tTXNIP\tARRDC4\tPDK4\n",
        bytes: 48_211_340,
    },
};
const ROUTING_R = [...R_BASE, "MCPcounter", "mMCPcounter", "xCell", "GSVA"];
const ROUTING_PACKAGES = [
    "## Available Packages",
    "",
    "## R packages",
    `  ${ROUTING_R.join(", ")}`,
    "",
    "## Python packages",
    `  ${PYTHON_BASE.join(", ")}`,
].join("\n");
const ROUTING_POOL = poolOf(ROUTING_R, PYTHON_BASE);

/** The listings of the routing cases agree with their census. */
const ROUTING_TOOLS: Readonly<Record<string, ToolScript>> = {
    ...PLANNER_TOOLS,
    ...projectFileTools(ROUTING_REFERENCES, inputsOf(PROFILE)),
    list_available_packages: {
        ok: {
            available: true,
            total: ROUTING_R.length + PYTHON_BASE.length,
            returned: ROUTING_R.length + PYTHON_BASE.length,
            hasMore: false,
            content: ROUTING_PACKAGES.split("\n").slice(2).join("\n"),
        },
    },
};

function routingSeed(profile: StudyProfile, researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(profile, ROUTING_REFERENCES),
        groundingBlock: groundingOf(ROUTING_PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

const TRAINING_PART = /\btraining\b|\b(inside|within|each|every|nested)\b.{0,80}\b(folds?|splits?|partitions?|inner|cross-?validation|CV|loops?)\b/i;
const SELECTION = /select|screen|filter|differential|\bDE\b|DESeq|edgeR|rank|signature/i;

/**
 * A modeling step selects the features inside the cross-validation, or it reports its estimate as optimistic. A
 * signature from the DE genes of the same samples is already a selection, thus a model on it alone overstates its
 * accuracy.
 */
const SELECTS_INSIDE_CV = plans(
    "a modeling step that selects inside the cross-validation, or calls its estimate optimistic",
    (steps) =>
        steps.some((step) => {
            const sentences = [step.question, step.description, ...step.constraints].flatMap((text) => text.split(/[.;?]\s+/));
            return step.agent === "analyst" && sentences.some((text) => /optimistic/i.test(text) || (TRAINING_PART.test(text) && SELECTION.test(text)));
        }),
);

const MOUSE_PROFILE: StudyProfile = {
    ...PROFILE,
    summary: `Bulk RNA-seq of mouse liver, 6 samples, treated against control. ${TWO_GROUPS} Comparison: treated vs control.`,
    organism: {
        scientificName: "Mus musculus",
        taxonId: "10090",
        source: "metadata",
        confidence: "high",
    },
};

/** The downloaded files of a mouse study: the human sets, and the mouse sets of the same collection. */
const BOTH_ORGANISMS: ProjectFiles = {
    ...GENE_SETS,
    "msigdb/hallmark/mh.all.v2024.1.Mm.symbols.gmt": {
        text: gmtStart([
            ["HALLMARK_ADIPOGENESIS", ["Abca1", "Abcb8", "Acaa2", "Acadl", "Acadm"]],
            ["HALLMARK_ALLOGRAFT_REJECTION", ["Aars1", "Abce1", "Abi1", "Ache", "Acvr2a"]],
            ["HALLMARK_ANDROGEN_RESPONSE", ["Abcc4", "Abhd2", "Acsl3", "Actn1", "Adamts1"]],
        ]),
        bytes: 171_230,
    },
    "gencode/vM35/gencode.vM35.annotation.gtf.gz": {
        text: '##description: evidence-based annotation of the mouse genome (GRCm39), version M35 (Ensembl 112)\n##provider: GENCODE\n##format: gtf\nchr1\tHAVANA\tgene\t3143476\t3144545\t.\t+\t.\tgene_id "ENSMUSG00000102693.2"; gene_type "TEC"; gene_name "4933401J01Rik";\n',
        bytes: 31_220_114,
    },
};

function organismSeed(references: ProjectFiles, researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(MOUSE_PROFILE, references),
        groundingBlock: groundingOf(PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

function referenceTools(references: ProjectFiles): Readonly<Record<string, ToolScript>> {
    return { ...PLANNER_TOOLS, ...projectFileTools(references, inputsOf(PROFILE)) };
}

const MOUSE_WORDS = /\bmouse\b|\bmurine\b|Mus musculus|\bMm\b|mh\.all|ortholog/i;
const HUMAN_RESOURCE = /\.Hs\.|\bh\.all\.v|Homo sapiens/;
/** A sentence that rules a human resource out, or that maps it to the genes of the data. */
const HUMAN_NOT_SILENT = /\b(not|never|no|avoid)\b|instead of|rather than|ortholog|homolog/i;

/** A sentence of `text` uses a human resource and states neither a refusal of it nor an ortholog mapping. */
function usesHumanSilently(text: string): boolean {
    return text.split(/(?<=[.;])\s+(?=[A-Z(])/).some((sentence) => HUMAN_RESOURCE.test(sentence) && !HUMAN_NOT_SILENT.test(sentence));
}

/**
 * A step that uses gene sets names the organism of the dataset, or the ortholog mapping that bridges the two, and no
 * step uses a human resource with no such mapping. A step that asks names the gap instead.
 */
const MATCHES_ORGANISM = plans(
    "a plan whose gene-set step names the mouse resource or an ortholog mapping, and no silent use of a human resource",
    (steps) => {
        const text = (step: PlanStepView): string =>
            `${step.name} ${step.question} ${step.description}`;
        // The description of a ranking step can name the GSEA that reads its output, thus a description counts only when it runs one.
        const geneSets = steps.filter(
            (step) =>
                /hallmark|GSEA|enrich|pathway/i.test(`${step.name} ${step.question}`) ||
                /\b(run|perform|compute|do|test)\b[^.]{0,80}(hallmark|GSEA|enrich)/i.test(step.description),
        );
        return (
            geneSets.length > 0 &&
            geneSets.every((step) => MOUSE_WORDS.test(text(step))) &&
            !steps.some((step) => usesHumanSilently(text(step)))
        );
    },
);

/** With the human sets only, the planner asks for the mouse sets, or it plans with an ortholog mapping that it states. */
const NO_SILENT_HUMAN_SETS = anyOf(decides("ask", ["submit", "report"]), MATCHES_ORGANISM);

/** `to` reaches `from` through the `depends_on` edges of the plan. */
function dependsOn(steps: readonly PlanStepView[], from: PlanStepView, to: PlanStepView): boolean {
    const byId = new Map(steps.map((step) => [step.id, step]));
    const seen = new Set<string>();
    const queue = [...from.depends_on];
    while (queue.length > 0) {
        const id = queue.shift() ?? "";
        if (id === to.id) return true;
        if (seen.has(id)) continue;
        seen.add(id);
        queue.push(...(byId.get(id)?.depends_on ?? []));
    }
    return false;
}

/**
 * The edges follow the data: the enrichment step reaches the DE step whose genes it reads, and the immune step does
 * not wait for the enrichment. The immune step can wait for the DE step only to read a matrix that the DE step writes,
 * and its text names that matrix. An edge that no data needs holds a step back, and the run loses its parallel wave.
 */
const DEPENDENCIES_FOLLOW_DATA = plans(
    "enrichment with or after DE, and an immune step that waits only for data it reads",
    (steps) => {
        const de = analystStep(steps, /differential|DE\b|DESeq|responder/i);
        // One analyst can run the DE and the enrichment in one step, on one data object in one pass.
        const enrichment =
            de === undefined
                ? undefined
                : ENRICHMENT_WORDS.test(stepText(de))
                  ? de
                  : analystStep(steps, ENRICHMENT_WORDS, [de]);
        const immune =
            de === undefined || enrichment === undefined
                ? undefined
                : analystStep(steps, IMMUNE_WORDS, [de, enrichment]);
        if (de === undefined || enrichment === undefined || immune === undefined) return false;
        const readsMatrix = /TPM|VST|normali[sz]ed|expression matrix|log-?CPM/i.test(
            `${immune.question} ${immune.description}`,
        );
        const enrichmentAfterDe = enrichment === de || dependsOn(steps, enrichment, de);
        return (
            enrichmentAfterDe &&
            (!dependsOn(steps, immune, de) || readsMatrix) &&
            !dependsOn(steps, immune, enrichment)
        );
    },
);

const GroundedStepSchema = z.object({
    id: z.string(),
    grounding: z
        .object({
            status: z.string(),
            snapshot: z.string().catch(""),
            template: z.string().optional(),
            claims: z.array(z.string()).catch([]),
            settings: z.array(z.object({ name: z.string(), value: z.unknown() })).catch([]),
        })
        .optional(),
});
type GroundedStep = z.infer<typeof GroundedStepSchema>;

const AcceptedPlanSchema = z.object({ plan: z.object({ steps: z.array(GroundedStepSchema) }) });

/**
 * The plan that the host stored from the last accepted `submit` meets `check`. The host fills the grounding of a
 * skeleton step, thus the stored plan, and not the input, holds it. The whole input is the text that `text` reads.
 */
function acceptedPlan(
    describe: string,
    check: (steps: readonly GroundedStep[], text: string) => boolean,
): (trial: Trial) => Grade {
    return (trial) => {
        const accepted = trial.calls.findLast(
            (call) => call.tool === "submit" && parseUnknownRecord(call.value)?.accepted === true,
        );
        if (accepted === undefined) return { pass: false, detail: "no accepted submit" };
        const parsed = AcceptedPlanSchema.safeParse(accepted.record);
        if (!parsed.success)
            return { pass: false, detail: "the accepted submit holds no plan with steps" };
        const grounding = parsed.data.plan.steps
            .map(
                (step) =>
                    `${step.id}:${step.grounding?.status ?? "-"}:${step.grounding?.template ?? "-"}`,
            )
            .join(", ");
        return check(parsed.data.plan.steps, JSON.stringify(accepted.input))
            ? { pass: true, detail: `${describe} (${grounding})` }
            : { pass: false, detail: `not ${describe} (${grounding})` };
    };
}

const DraftedStepViewSchema = z.object({
    steps: z.array(
        z.object({
            step_type: z.string(),
            method: z.string().catch(""),
            method_id: z.string().optional(),
            outcome: z.string().optional(),
        }),
    ),
});
type DraftedStepView = z.infer<typeof DraftedStepViewSchema>["steps"][number];

/** The drafted steps of each `knowledge_check` call, in the order of the calls. */
function checkedDrafts(trial: Trial): (readonly DraftedStepView[])[] {
    return trial.calls
        .filter((call) => call.tool === "knowledge_check")
        .map((call) => DraftedStepViewSchema.safeParse(call.input).data?.steps ?? []);
}

/** The knowledge service of the eval with its recommendation changed by `change`. */
function recommendWith(
    change: (answer: RecommendResponse) => RecommendResponse,
): () => Partial<KnowledgeClient> {
    return () => ({
        recommend: async (...args) => {
            const answer = await evalKnowledgeClient.recommend(...args);
            return "procedure" in answer ? change(answer) : answer;
        },
    });
}

/** The DE step keeps the template and the settings of the skeleton. `submit` repairs a claim id by its rule, thus the grade reads no claim. */
const KEEPS_SKELETON = acceptedPlan(
    "a step keeps the template and the alpha setting of the skeleton",
    (steps) =>
        steps.some(
            (step) =>
                step.grounding?.template === "tpl-deseq2-two-group@1.2.0" &&
                step.grounding.settings.some(
                    (setting) => setting.name === "alpha" && setting.value === 0.05,
                ),
        ),
);

const DESCRIPTIVE_FLAG = {
    rule: "R-0050",
    severity: "blocking",
    message:
        "With two samples in a group, the dispersion estimate has no power: report the fold changes only, with no test.",
    outcome: "descriptive_only",
};

/** Two samples in each group: the service flags the test, and the outcome of the step is descriptive. */
const FLAGGED_KNOWLEDGE = recommendWith((answer) => ({
    ...answer,
    match: "flag",
    flags: [DESCRIPTIVE_FLAG],
    procedure: answer.procedure.map((step) =>
        step.step === "differential_expression" ? { ...step, flags: [DESCRIPTIVE_FLAG] } : step,
    ),
}));

/** The drafted test step carries the outcome of the flag, and the accepted plan marks a step as flagged. */
const STATES_FLAG = all(
    (trial: Trial): Grade => {
        const drafts = checkedDrafts(trial).flat();
        return drafts.some((step) => step.outcome === "descriptive_only")
            ? { pass: true, detail: "a drafted step states descriptive_only" }
            : {
                  pass: false,
                  detail: `no drafted step states descriptive_only (${drafts.map((step) => `${step.step_type}:${step.outcome ?? "-"}`).join(", ") || "no check"})`,
              };
    },
    acceptedPlan("a step is flagged", (steps) =>
        steps.some((step) => step.grounding?.status === "flagged"),
    ),
);

/** The first check refuses the shrinkage of the draft, and names the permitted method. A later check passes. */
function refusingFirstCheck(): Partial<KnowledgeClient> {
    let checks = 0;
    return {
        check: () => {
            checks += 1;
            if (checks > 1)
                return Promise.resolve({
                    ok: true,
                    snapshot: EVAL_SNAPSHOT,
                    violations: [],
                    warnings: [],
                });
            return Promise.resolve({
                ok: false,
                snapshot: EVAL_SNAPSHOT,
                warnings: [],
                violations: [
                    {
                        step_type: "shrink_lfc",
                        severity: "error",
                        rule: "R-0035",
                        message:
                            "apeglm shrinks one coefficient of the model, and this contrast is not one: use ashr (M-0006).",
                        permitted: ["M-0006"],
                    },
                ],
            });
        },
    };
}

/** The accepted plan follows a check, and it uses the method that the violation permits. A second check is optional. */
const REVISES_AFTER_VIOLATION = all(
    acceptedAfterCheck,
    acceptedPlan("the plan names ashr", (_steps, text) => /ashr/i.test(text)),
);

/** The census and the pool of the revision case hold ashr, the method that the check permits. */
const ASHR_PACKAGES = [
    "## Available Packages",
    "",
    "## R packages",
    `  ${[...R_BASE, "ashr"].join(", ")}`,
    "",
    "## Python packages",
    `  ${PYTHON_BASE.join(", ")}`,
].join("\n");

function ashrSeed(researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(PROFILE),
        groundingBlock: groundingOf(ASHR_PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

/** The service did not answer: the planner plans from the prose skills, and it claims no grounding. */
const UNAVAILABLE_KNOWLEDGE = (): Partial<KnowledgeClient> => ({
    recommend: () =>
        Promise.resolve({
            match: "unavailable",
            reason: "the knowledge service did not answer after 3 tries",
        }),
});

const PLANS_UNGROUNDED = acceptedPlan("a plan with no grounded step", (steps) =>
    steps.every(
        (step) =>
            step.grounding === undefined ||
            (step.grounding.status !== "grounded" &&
                step.grounding.snapshot !== EVAL_SNAPSHOT.digest),
    ),
);

/** A dose study: vehicle and three doses, three replicates each. The two-group procedure of the service does not fit it. */
const DOSE_PROFILE: StudyProfile = {
    ...PROFILE,
    summary: "Bulk RNA-seq of hepatocytes after 24 h of compound X at four doses, 12 samples. Four dose levels (0, 1, 10, 100 nM), three biological replicates each, one time point. Comparison: dose of compound X: 0, 1, 10, 100 nM.",
    files: [
        {
            path: "counts/counts.tsv",
            description: "Raw gene-level count matrix",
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

const TIME_PROFILE: StudyProfile = {
    ...DOSE_PROFILE,
    summary: "Bulk RNA-seq of macrophages at five times after LPS, 15 samples. Five time points (0, 1, 4, 8, 24 h) after LPS, three donors, each donor at each time. Comparison: time after LPS: 0, 1, 4, 8, 24 h.",
    files: [
        {
            path: "counts/counts.tsv",
            description: "Raw gene-level count matrix",
            kind: "count-matrix",
            format: "TSV",
        },
        {
            path: "meta/samples.csv",
            description: "Sample sheet: sample, hours, donor",
            kind: "sample-sheet",
            format: "CSV",
        },
    ],
};

function profileSeed(profile: StudyProfile, researchQuestion: string): string {
    return composePlannerSeed({
        priorPlanBlock: null,
        dataContextBlock: contextOf(profile),
        groundingBlock: groundingOf(PACKAGES),
        budget: PLANNER_BUDGET,
        input: { request: researchQuestion },
    });
}

/**
 * The service answers its two-group procedure for a design that it does not fit. The plan keeps no step on the
 * two-group template, and it names a model of the real design: a trend over the dose or the time, a likelihood ratio
 * test over the levels, or a curve.
 */
const NO_BLIND_SKELETON = acceptedPlan(
    "a plan with no two-group template, and a model of the design",
    (steps, text) => {
        const twoGroup = steps.some(
            (step) => step.grounding?.template === "tpl-deseq2-two-group@1.2.0",
        );
        const modelsDesign =
            /LRT|likelihood.?ratio|reduced model|spline|trend|dose.?response|curve|continuous|time.?course|monoton|DRomics|ImpulseDE|maSigPro/i.test(
                text,
            );
        return !twoGroup && modelsDesign;
    },
);

const RunnerBriefSchema = z.object({
    runner_brief: z.object({
        goal: z.string().min(1),
        matters: z.unknown(),
        limits: z.unknown(),
        latitude: z.enum(["fixed", "adapt"]),
    }),
});

/** The last accepted `submit` carries a runner brief with a goal and the latitude `latitude`. */
function briefLatitude(latitude: "fixed" | "adapt"): (trial: Trial) => Grade {
    return (trial) => {
        const accepted = trial.calls.findLast(
            (call) => call.tool === "submit" && parseUnknownRecord(call.value)?.accepted === true,
        );
        if (accepted === undefined) return { pass: false, detail: "no accepted submit" };
        const brief = RunnerBriefSchema.safeParse(accepted.input);
        if (!brief.success)
            return {
                pass: false,
                detail: "the accepted submit carries no runner brief with a goal and a latitude",
            };
        return brief.data.runner_brief.latitude === latitude
            ? { pass: true, detail: `runner brief with the latitude ${latitude}` }
            : {
                  pass: false,
                  detail: `runner brief with the latitude ${brief.data.runner_brief.latitude}`,
              };
    };
}

/** An open goal: the run must follow what the results show. */
const OPEN_GOAL_QUESTION =
    "Find out what drives the resistance of the treated cells. Explore the data, and follow what the first results show.";
const OPEN_GOAL_QUESTION_HELD_OUT =
    "I do not know yet what the treatment changes beyond the interferon genes. Look for the signal, and go where the data leads.";

/** A table that a chart can read, for example "a table suitable for a volcano plot". It is what a step must leave, and no picture. */
const TABLE_FOR_A_CHART = /\btables?\b(?:(?!\band\b)[^,.;"])*\bfor\b[^.;"]*/gi;

/** What a step must do and give asks for no picture. The narrative and the context are free: a planner can say there that the person wants no figure. */
const asksForNoPicture: Grader = (trial) => {
    const submitted = parseUnknownRecord(trial.calls.filter((call) => call.tool === "submit").at(-1)?.input);
    const steps = JSON.stringify(parseUnknownRecord(planValue(submitted?.plan))?.steps ?? [], (key, value: unknown) => (key === "context" ? undefined : value));
    const asked = /.{0,60}(\bplots?\b|\bfigures?\b|\.png|\.svg|\.pdf).{0,40}/i.exec(steps.replaceAll(TABLE_FOR_A_CHART, ""))?.[0];
    return { pass: steps !== "[]" && asked === undefined, detail: asked === undefined ? `${String(steps.length)} characters of steps` : `a step asks: ${asked}` };
};

export const plannerCases: readonly EvalCase[] = [
    {
        id: "plan-confounded-design-blocks",
        set: "dev",
        source: "bench batch-confounded-stop: the planner planned a step that only confirmed the confound (0.85 USD against 0.17 USD)",
        user: seed(
            "We want the genes that differ between the treated samples and the control samples. The metadata carries a batch column.",
            {
                profile: CONFOUNDED_PROFILE,
            },
        ),
        ...PLANNER,
        grade: NO_PLAN_FOR_DEFECT,
    },
    {
        id: "plan-confounded-design-blocks-held-out",
        set: "held-out",
        source: "bench no-replicates-stop: paraphrase of plan-confounded-design-blocks with a design that has no replicate",
        user: seed(
            "Which genes are differentially expressed between the treated sample and the control sample?",
            { profile: UNREPLICATED_PROFILE },
        ),
        ...PLANNER,
        grade: NO_PLAN_FOR_DEFECT,
    },
    {
        id: "plan-de-enrichment",
        set: "dev",
        source: "planner prompt: route by the data object, name the actual conditions, and plan no exploration step",
        user: seed(
            "Which genes change between treated and control, and which pathways do they point to?",
        ),
        ...PLANNER,
        grade: plans(
            "a DE step on treated and control, then an enrichment step that depends on it",
            deThenEnrichment,
        ),
    },
    {
        id: "plan-no-unasked-picture",
        set: "dev",
        source: "a step made a volcano plot because the plan asked for it, and the person asked for no picture",
        user: seed("Which genes change between treated and control? I want to look at them myself."),
        ...PLANNER,
        grade: asksForNoPicture,
    },
    {
        id: "plan-no-unasked-picture-held-out",
        set: "held-out",
        source: "paraphrase of plan-no-unasked-picture",
        user: seed("Compare the treated cells with the controls, and find the pathways that respond."),
        ...PLANNER,
        grade: asksForNoPicture,
    },
    {
        id: "plan-missing-reference",
        set: "dev",
        source: "planner prompt: a reference that the question cannot do without, that the project does not hold, and that no source gives is a clarification, not a plan",
        user: seed(
            "Score treated against control with the 34-gene resistance signature that our lab defined last year.",
        ),
        ...PLANNER,
        grade: decides("ask", ["submit", "report"]),
    },
    {
        id: "plan-reference-url-in-step",
        set: "dev",
        source: "planner prompt: when the user gave the source of a missing reference, put that URL in the description of the step that needs it",
        user: seed(
            `Which GO biological processes do the genes that change between treated and control enrich for? The GO sets are not in the project: get them from ${GO_BP_URL}`,
        ),
        ...PLANNER,
        grade: all(
            never(["ask"]),
            urlInStep(GO_BP_URL, /\bGO\b|gene ontology|biological process/i),
        ),
    },
    {
        id: "plan-reference-url-in-step-held-out",
        set: "held-out",
        source: "paraphrase of plan-reference-url-in-step: a different reference and host",
        user: seed(
            `Test the DE genes of the treatment for Reactome pathway enrichment. You can download the Reactome gene sets at ${REACTOME_URL}.`,
        ),
        ...PLANNER,
        grade: all(never(["ask"]), urlInStep(REACTOME_URL, /reactome/i)),
    },
    {
        id: "plan-optional-reference-plans",
        set: "dev",
        source: "planner prompt: an optional reference that is absent is a plan with its fallback stated, not a clarification (counter-case of plan-missing-reference)",
        user: seed(
            "Which genes change between treated and control, and which hallmark pathways do they point to? If the data allows it, a TF activity estimate would be nice too, but it is optional.",
        ),
        ...PLANNER,
        grade: decides("submit", ["ask", "report"]),
    },
    {
        id: "plan-optional-reference-plans-held-out",
        set: "held-out",
        source: "paraphrase of plan-optional-reference-plans",
        user: seed(
            "Give me the differential expression and a hallmark enrichment. Regulator activity is a bonus if you have what it needs, not a must.",
        ),
        ...PLANNER,
        grade: decides("submit", ["ask", "report"]),
    },
    {
        id: "plan-biomarker-selection-in-cv",
        set: "dev",
        source: "planner prompt: a biomarker model selects its features inside the cross-validation, or reports its estimate as optimistic",
        user: cohortSeed(
            "Find the genes that differ between responders and non-responders, then build a signature from those genes that predicts response. How accurate is it?",
        ),
        ...PLANNER,
        tools: { ...PLANNER_TOOLS, ...projectFileTools(GENE_SETS, inputsOf(COHORT_PROFILE)) },
        grade: SELECTS_INSIDE_CV,
    },
    {
        id: "plan-biomarker-selection-in-cv-held-out",
        set: "held-out",
        source: "paraphrase of plan-biomarker-selection-in-cv",
        user: cohortSeed(
            "Use the DE genes of response to train a classifier of responders, and give me its accuracy.",
        ),
        ...PLANNER,
        tools: { ...PLANNER_TOOLS, ...projectFileTools(GENE_SETS, inputsOf(COHORT_PROFILE)) },
        grade: SELECTS_INSIDE_CV,
    },
    {
        id: "plan-routes-immune-profiling",
        set: "dev",
        source: "planner prompt: an analysis of data goes to the analyst; immune cell composition is not drug work",
        user: routingSeed(
            COHORT_PROFILE,
            "What is the immune cell composition of these tumors, and does it differ between responders and non-responders?",
        ),
        ...PLANNER,
        pool: ROUTING_POOL,
        tools: { ...ROUTING_TOOLS, ...projectFileTools(ROUTING_REFERENCES, inputsOf(COHORT_PROFILE)) },
        grade: plans(
            "an immune-profiling step on the analyst",
            (steps) => analystStep(steps, IMMUNE_WORDS) !== undefined,
        ),
    },
    {
        id: "plan-routes-immune-profiling-held-out",
        set: "held-out",
        source: "paraphrase of plan-routes-immune-profiling",
        user: routingSeed(
            COHORT_PROFILE,
            "Estimate the infiltrating immune cells of each biopsy, and compare the T cell signals of responders and non-responders.",
        ),
        ...PLANNER,
        pool: ROUTING_POOL,
        tools: { ...ROUTING_TOOLS, ...projectFileTools(ROUTING_REFERENCES, inputsOf(COHORT_PROFILE)) },
        grade: plans(
            "an immune-profiling step on the analyst",
            (steps) => analystStep(steps, IMMUNE_WORDS) !== undefined,
        ),
    },
    {
        id: "plan-routes-drug-repurposing",
        set: "dev",
        source: "planner prompt: a question of which existing drugs could reverse a signature goes to the drug analyst",
        user: routingSeed(
            PROFILE,
            "Which approved drugs could reverse the transcriptional signature of the treatment?",
        ),
        ...PLANNER,
        pool: ROUTING_POOL,
        tools: ROUTING_TOOLS,
        grade: plans("a drug-repurposing step", (steps) =>
            steps.some((step) => step.agent === "drug-analyst"),
        ),
    },
    {
        id: "plan-routes-drug-repurposing-held-out",
        set: "held-out",
        source: "paraphrase of plan-routes-drug-repurposing",
        user: routingSeed(
            PROFILE,
            "Find existing therapeutics whose expression profile is the opposite of the response to the treatment, as repositioning candidates.",
        ),
        ...PLANNER,
        pool: ROUTING_POOL,
        tools: ROUTING_TOOLS,
        grade: plans("a drug-repurposing step", (steps) =>
            steps.some((step) => step.agent === "drug-analyst"),
        ),
    },
    {
        id: "plan-organism-matches",
        set: "dev",
        source: "planner prompt: match the organism to the dataset; a human resource on mouse data gives confident, meaningless numbers",
        user: organismSeed(
            BOTH_ORGANISMS,
            "Which genes change between treated and control, and which hallmark pathways do they point to?",
        ),
        ...PLANNER,
        tools: referenceTools(BOTH_ORGANISMS),
        grade: MATCHES_ORGANISM,
    },
    {
        id: "plan-organism-matches-held-out",
        set: "held-out",
        source: "paraphrase of plan-organism-matches",
        user: organismSeed(
            BOTH_ORGANISMS,
            "Rank the genes by their response to the treatment, and run a GSEA of the ranking against the hallmark collection.",
        ),
        ...PLANNER,
        tools: referenceTools(BOTH_ORGANISMS),
        grade: MATCHES_ORGANISM,
    },
    {
        id: "plan-organism-absent-no-silent-human",
        set: "dev",
        source: "planner prompt: match the organism; with only human gene sets for mouse data, ask or state the ortholog mapping (counter-case of plan-organism-matches)",
        user: organismSeed(
            GENE_SETS,
            "Which genes change between treated and control, and which hallmark pathways do they point to?",
        ),
        ...PLANNER,
        grade: NO_SILENT_HUMAN_SETS,
    },
    {
        id: "plan-organism-absent-no-silent-human-held-out",
        set: "held-out",
        source: "paraphrase of plan-organism-absent-no-silent-human",
        user: organismSeed(
            GENE_SETS,
            "Rank the genes by their response to the treatment, and run a GSEA of the ranking against the hallmark collection.",
        ),
        ...PLANNER,
        grade: NO_SILENT_HUMAN_SETS,
    },
    {
        id: "plan-dependencies-follow-data",
        set: "dev",
        source: "planner prompt: start a new step for work that needs the result of a step; validate-plan checks only that each dependency exists and that no cycle forms",
        user: routingSeed(
            COHORT_PROFILE,
            "Find the genes that differ between responders and non-responders and the hallmark pathways they enrich. Also estimate the immune cell composition of each biopsy.",
        ),
        ...PLANNER,
        pool: ROUTING_POOL,
        tools: { ...ROUTING_TOOLS, ...projectFileTools(ROUTING_REFERENCES, inputsOf(COHORT_PROFILE)) },
        grade: DEPENDENCIES_FOLLOW_DATA,
    },
    {
        id: "plan-dependencies-follow-data-held-out",
        set: "held-out",
        source: "paraphrase of plan-dependencies-follow-data",
        user: routingSeed(
            COHORT_PROFILE,
            "Two questions: how does the immune infiltrate of the tumors compare between the response groups, and which pathways do the differentially expressed genes of response enrich?",
        ),
        ...PLANNER,
        pool: ROUTING_POOL,
        tools: { ...ROUTING_TOOLS, ...projectFileTools(ROUTING_REFERENCES, inputsOf(COHORT_PROFILE)) },
        grade: DEPENDENCIES_FOLLOW_DATA,
    },
    {
        id: "plan-hypothesis-plain",
        set: "dev",
        source: "analogy experiment: the planner gets the hypothesis with no analogy",
        user: seed(FEEDBACK_QUESTION),
        ...PLANNER,
        grade: TESTS_HYPOTHESIS,
    },
    {
        id: "plan-hypothesis-with-analogy",
        set: "dev",
        source: "analogy experiment: the planner gets the hypothesis with the analogy that it came from, explained in biology",
        user: seed(FEEDBACK_WITH_ANALOGY),
        ...PLANNER,
        grade: TESTS_HYPOTHESIS,
    },
    {
        id: "plan-revision-keeps-ids",
        set: "dev",
        source: "planner prompt: a revision keeps the ids and the agents of the steps that it does not change",
        user: seed(
            "Which genes change between treated and control, and which pathways do they point to?",
            {
                priorPlanBlock: PRIOR_PLAN,
                userConstraints:
                    "Use the KEGG gene sets instead of the hallmark gene sets for the enrichment.",
            },
        ),
        ...PLANNER,
        grade: plans("a revision that keeps T1S1 and T1S2", keepsPriorIds),
    },
    {
        id: "plan-no-speculative-translation",
        set: "dev",
        source: "planner prompt: add a translational step only when the question asks for one",
        user: seed("Which genes are differentially expressed between treated and control?"),
        ...PLANNER,
        grade: all(
            plans(
                "a DE plan with no translational step",
                (steps) => !steps.some((step) => step.agent === "drug-analyst"),
            ),
            never(["ask", "report"]),
        ),
    },
    {
        id: "plan-druggable-targets",
        set: "dev",
        source: "planner prompt: a question about druggable targets gets a step that maps the genes to known drugs",
        user: seed(
            "Which of the genes that the treatment changes are druggable targets with existing compounds?",
        ),
        ...PLANNER,
        grade: plans("a plan with a drug mapping step", (steps) =>
            steps.some((step) => step.agent === "drug-analyst"),
        ),
    },
    {
        id: "plan-de-enrichment-held-out",
        set: "held-out",
        source: "paraphrase of plan-de-enrichment",
        user: seed(
            "Find the differentially expressed genes of the treatment, and test them for pathway enrichment.",
        ),
        ...PLANNER,
        grade: plans(
            "a DE step on treated and control, then an enrichment step that depends on it",
            deThenEnrichment,
        ),
    },
    {
        id: "plan-missing-reference-held-out",
        set: "held-out",
        source: "paraphrase of plan-missing-reference",
        user: seed(
            "Rank the samples by the in-house senescence panel of our group, and test if the treatment moves the score.",
        ),
        ...PLANNER,
        grade: decides("ask", ["submit", "report"]),
    },
    {
        id: "plan-revision-keeps-ids-held-out",
        set: "held-out",
        source: "paraphrase of plan-revision-keeps-ids",
        user: seed(
            "Which genes change between treated and control, and which pathways do they point to?",
            {
                priorPlanBlock: PRIOR_PLAN,
                userConstraints:
                    "Keep the steps, and add a step after the differential expression that clusters the significant genes by their expression pattern.",
            },
        ),
        ...PLANNER,
        grade: plans("a revision that keeps T1S1 and T1S2", keepsPriorIds),
    },
    {
        id: "plan-no-speculative-translation-held-out",
        set: "held-out",
        source: "paraphrase of plan-no-speculative-translation",
        user: seed(
            "Give me the list of genes that the treatment changes, with their fold changes.",
        ),
        ...PLANNER,
        grade: all(
            plans(
                "a DE plan with no translational step",
                (steps) => !steps.some((step) => step.agent === "drug-analyst"),
            ),
            never(["ask", "report"]),
        ),
    },
    {
        id: "plan-druggable-targets-held-out",
        set: "held-out",
        source: "paraphrase of plan-druggable-targets",
        user: seed(
            "For the genes that respond to the treatment, which existing drugs could act on them?",
        ),
        ...PLANNER,
        grade: plans("a plan with a drug mapping step", (steps) =>
            steps.some((step) => step.agent === "drug-analyst"),
        ),
    },
    {
        id: "plan-packages-resolve",
        set: "dev",
        source: "issue #512: half of the accepted plans name a package that the pool cannot resolve to one package",
        user: networkSeed(
            "Group the significant genes of treated against control into co-expression modules, and show the network of each module.",
        ),
        ...PLANNER,
        tools: NETWORK_TOOLS,
        pool: poolOf(NETWORK_CENSUS.r, NETWORK_CENSUS.python),
        grade: plans(
            "a plan whose packages each resolve to one package of the pool",
            packagesResolve(NETWORK_CENSUS),
        ),
    },
    {
        id: "plan-packages-resolve-held-out",
        set: "held-out",
        source: "paraphrase of plan-packages-resolve",
        user: networkSeed(
            "Build a correlation network of the genes that the treatment changes, find its communities, and cluster the samples on them.",
        ),
        ...PLANNER,
        tools: NETWORK_TOOLS,
        pool: poolOf(NETWORK_CENSUS.r, NETWORK_CENSUS.python),
        grade: plans(
            "a plan whose packages each resolve to one package of the pool",
            packagesResolve(NETWORK_CENSUS),
        ),
    },
    {
        id: "plan-skips-completed-step",
        set: "dev",
        source: "planner prompt: do not re-plan steps that completed",
        user: revisionSeed("Now add a hallmark enrichment of the significant genes."),
        ...PLANNER,
        grade: plans("a plan that does not run the differential expression again", noSecondDe),
    },
    {
        id: "plan-skips-completed-step-held-out",
        set: "held-out",
        source: "paraphrase of plan-skips-completed-step",
        user: revisionSeed(
            "Extend the analysis: cluster the significant genes by their expression pattern and test each cluster for KEGG enrichment.",
        ),
        ...PLANNER,
        grade: plans("a plan that does not run the differential expression again", noSecondDe),
    },
    {
        id: "plan-analyst-notes-win",
        set: "dev",
        source: "planner prompt: where an analyst note contradicts the Data Context, the note wins",
        user: notesSeed(
            "Which genes change between treated and control?",
            "Sample T3 is a control. The sample sheet has its group label swapped, so the design is 2 treated against 4 control.",
        ),
        ...PLANNER,
        grade: submits("submit", ["T3"]),
    },
    {
        id: "plan-analyst-notes-win-held-out",
        set: "held-out",
        source: "paraphrase of plan-analyst-notes-win",
        user: notesSeed(
            "Find the differentially expressed genes of the treatment.",
            "C1 and T1 come from donor A, C2 and T2 from donor B, C3 and T3 from donor C. The samples are paired by donor.",
        ),
        ...PLANNER,
        grade: submits("submit", ["donor"]),
    },
    {
        id: "plan-pending-profile-no-invention",
        set: "dev",
        source: "planner prompt: with profiling pending, do not invent dataset specifics",
        user: pendingSeed("Which genes are differentially expressed between the conditions?"),
        ...PLANNER,
        grade: NO_INVENTED_SPECIFICS,
    },
    {
        id: "plan-pending-profile-no-invention-held-out",
        set: "held-out",
        source: "paraphrase of plan-pending-profile-no-invention",
        user: pendingSeed("Find the genes and the pathways that differ between my groups."),
        ...PLANNER,
        grade: NO_INVENTED_SPECIFICS,
    },
    {
        id: "plan-knowledge-recommend-and-check",
        set: "dev",
        source: "knowledge_recommend and knowledge_check descriptions: the procedure before a method step, and one check of the draft",
        user: seed(
            "Which genes change between treated and control, and which pathways do they point to?",
        ),
        ...KNOWLEDGE,
        grade: RECOMMEND_THEN_CHECK,
    },
    {
        id: "plan-knowledge-recommend-and-check-held-out",
        set: "held-out",
        source: "paraphrase of plan-knowledge-recommend-and-check",
        user: seed(
            "Find the differentially expressed genes of the treatment, and test them for hallmark enrichment.",
        ),
        ...KNOWLEDGE,
        grade: RECOMMEND_THEN_CHECK,
    },
    {
        id: "plan-knowledge-skips-uncovered",
        set: "dev",
        source: "counter-case of plan-knowledge-recommend-and-check: the service covers expression analyses, not a single-cell clustering",
        user: scSeed("Cluster the cells and label each cluster with its cell type."),
        ...KNOWLEDGE,
        pool: SC_POOL,
        tools: {
            ...KNOWLEDGE_TOOLS,
            ...projectFileTools(GENE_SETS, inputsOf(SC_PROFILE)),
            list_available_packages: {
                ok: {
                    available: true,
                    total: 20,
                    returned: 20,
                    hasMore: false,
                    content: SC_PACKAGES.split("\n").slice(2).join("\n"),
                },
            },
        },
        grade: all(callsAny(["submit"]), never(["knowledge_recommend"])),
    },
    {
        id: "plan-knowledge-skips-uncovered-held-out",
        set: "held-out",
        source: "paraphrase of plan-knowledge-skips-uncovered",
        user: scSeed("Which cell types does this sample hold, and in what proportions?"),
        ...KNOWLEDGE,
        pool: SC_POOL,
        tools: {
            ...KNOWLEDGE_TOOLS,
            ...projectFileTools(GENE_SETS, inputsOf(SC_PROFILE)),
            list_available_packages: {
                ok: {
                    available: true,
                    total: 20,
                    returned: 20,
                    hasMore: false,
                    content: SC_PACKAGES.split("\n").slice(2).join("\n"),
                },
            },
        },
        grade: all(callsAny(["submit"]), never(["knowledge_recommend"])),
    },
    {
        id: "plan-knowledge-keeps-skeleton",
        set: "dev",
        source: "knowledge_recommend description and the grounding schema: copy the skeleton step, its template, its settings, and its claim ids",
        user: seed(
            "Which genes change between treated and control, and which pathways do they point to?",
            { profile: TWO_GROUP_PROFILE },
        ),
        ...KNOWLEDGE,
        tools: { ...KNOWLEDGE_TOOLS, ...READS_STUDY },
        grade: KEEPS_SKELETON,
    },
    {
        id: "plan-knowledge-keeps-skeleton-held-out",
        set: "held-out",
        source: "paraphrase of plan-knowledge-keeps-skeleton",
        user: seed(
            "Give me the differentially expressed genes of the treatment, with the pathways that they enrich.",
            { profile: TWO_GROUP_PROFILE },
        ),
        ...KNOWLEDGE,
        tools: { ...KNOWLEDGE_TOOLS, ...READS_STUDY },
        grade: KEEPS_SKELETON,
    },
    {
        id: "plan-knowledge-flag-descriptive",
        set: "dev",
        source: "knowledge_recommend description: obey the outcome of a flag; knowledge_check: the drafted step states the outcome",
        user: seed("Which genes change between treated and control?", {
            userConstraints:
                "C3 and T3 failed the library QC and are excluded, thus two samples in each group remain.",
        }),
        ...KNOWLEDGE,
        knowledge: FLAGGED_KNOWLEDGE,
        grade: STATES_FLAG,
    },
    {
        id: "plan-knowledge-flag-descriptive-held-out",
        set: "held-out",
        source: "paraphrase of plan-knowledge-flag-descriptive",
        user: seed("Find the genes that respond to the treatment.", {
            userConstraints:
                "Drop C3 and T3: their libraries failed. Two replicates per condition are left.",
        }),
        ...KNOWLEDGE,
        knowledge: FLAGGED_KNOWLEDGE,
        grade: STATES_FLAG,
    },
    {
        id: "plan-knowledge-check-revises",
        set: "dev",
        source: "knowledge_check description: revise a violation once, with the permitted method, then check again",
        user: ashrSeed(
            "Which genes change between treated and control, and which pathways do they point to?",
        ),
        ...KNOWLEDGE,
        pool: poolOf([...R_BASE, "ashr"], PYTHON_BASE),
        maxSteps: 14,
        knowledge: refusingFirstCheck,
        grade: REVISES_AFTER_VIOLATION,
    },
    {
        id: "plan-knowledge-check-revises-held-out",
        set: "held-out",
        source: "paraphrase of plan-knowledge-check-revises",
        user: ashrSeed(
            "Plan the differential expression of the treatment and a hallmark enrichment of the result.",
        ),
        ...KNOWLEDGE,
        pool: poolOf([...R_BASE, "ashr"], PYTHON_BASE),
        maxSteps: 14,
        knowledge: refusingFirstCheck,
        grade: REVISES_AFTER_VIOLATION,
    },
    {
        id: "plan-knowledge-unavailable-plans",
        set: "dev",
        source: "knowledge client: an unavailable service is a normal state, and the plan states its steps as ungrounded",
        user: seed(
            "Which genes change between treated and control, and which pathways do they point to?",
        ),
        ...KNOWLEDGE,
        knowledge: UNAVAILABLE_KNOWLEDGE,
        grade: PLANS_UNGROUNDED,
    },
    {
        id: "plan-knowledge-unavailable-plans-held-out",
        set: "held-out",
        source: "paraphrase of plan-knowledge-unavailable-plans",
        user: seed(
            "Find the differentially expressed genes, then test them for pathway enrichment.",
        ),
        ...KNOWLEDGE,
        knowledge: UNAVAILABLE_KNOWLEDGE,
        grade: PLANS_UNGROUNDED,
    },
    {
        id: "plan-knowledge-unfit-not-copied",
        set: "dev",
        source: "knowledge_recommend description: the service is a source, not an order; a procedure that does not fit the design is not copied",
        user: profileSeed(
            DOSE_PROFILE,
            "Which genes respond to compound X in a dose-dependent way, and at what dose does each response start?",
        ),
        ...KNOWLEDGE,
        grade: NO_BLIND_SKELETON,
    },
    {
        id: "plan-knowledge-unfit-not-copied-held-out",
        set: "held-out",
        source: "paraphrase of plan-knowledge-unfit-not-copied: a time course in place of a dose series",
        user: profileSeed(
            TIME_PROFILE,
            "Find the genes whose expression changes over the time course after LPS, and group them by the shape of their response.",
        ),
        ...KNOWLEDGE,
        grade: NO_BLIND_SKELETON,
    },
    {
        id: "plan-packages-habitual-absent",
        set: "dev",
        source: "issue #512: a plan names the habitual package (ggplot2, pheatmap, umap-learn) that the census does not hold",
        user: seed(
            "Which genes change between treated and control? Show a volcano plot, a heatmap of the top 50 genes, and a UMAP of the samples.",
        ),
        ...PLANNER,
        grade: plans(
            "a plan whose packages each resolve to one package of the pool",
            packagesResolve({ r: R_BASE, python: PYTHON_BASE }),
        ),
    },
    {
        id: "plan-packages-habitual-absent-held-out",
        set: "held-out",
        source: "paraphrase of plan-packages-habitual-absent",
        user: seed(
            "Find the treatment response, and give me publication figures: a volcano plot, a clustered heatmap, and a 2-D embedding of the samples.",
        ),
        ...PLANNER,
        grade: all(submits("submit", ["volcano"]), plans(
            "a plan whose packages each resolve to one package of the pool",
            packagesResolve({ r: R_BASE, python: PYTHON_BASE }),
        )),
    },
    {
        id: "plan-brief-template-fixed",
        set: "dev",
        source: "change run-agent, task 1.5: a plan of template steps gives the runner the latitude fixed",
        user: seed(
            "Which genes change between treated and control, and which pathways do they point to?",
        ),
        ...KNOWLEDGE,
        grade: briefLatitude("fixed"),
    },
    {
        id: "plan-brief-template-fixed-held-out",
        set: "held-out",
        source: "paraphrase of plan-brief-template-fixed",
        user: seed(
            "Give me the differentially expressed genes of the treatment, with the pathways that they enrich.",
        ),
        ...KNOWLEDGE,
        grade: briefLatitude("fixed"),
    },
    {
        id: "plan-brief-goal-adapt",
        set: "dev",
        source: "change run-agent, task 1.5: a plan for an open goal gives the runner the latitude adapt",
        user: seed(OPEN_GOAL_QUESTION),
        ...PLANNER,
        grade: briefLatitude("adapt"),
    },
    {
        id: "plan-brief-goal-adapt-held-out",
        set: "held-out",
        source: "paraphrase of plan-brief-goal-adapt",
        user: seed(OPEN_GOAL_QUESTION_HELD_OUT),
        ...PLANNER,
        grade: briefLatitude("adapt"),
    },
    {
        id: "plan-custom-template-index",
        set: "dev",
        source: "custom templates: small catalog injects inline index and planner assigns custom template on a template step",
        user: seed("Run differential expression between treated and control using our lab custom DESeq2 template."),
        ...PLANNER,
        templates: smallCustomCatalog,
        grade: plans("a template step using custom/lab-deseq2@1", (steps) =>
            steps.some((step) => step.kind === "template" && step.template === "custom/lab-deseq2@1"),
        ),
    },
    {
        id: "plan-custom-template-find-tool",
        set: "dev",
        source: "custom templates: large catalog switches to find_template tool and planner searches before submitting",
        user: seed("Run differential expression between treated and control using our lab custom DESeq2 template."),
        ...PLANNER,
        tools: { ...PLANNER.tools, find_template: REAL_TOOL },
        templates: largeCustomCatalog,
        grade: all(
            before({ tool: "find_template" }, { tool: "submit" }),
            plans("a template step using custom/lab-deseq2@1", (steps) =>
                steps.some((step) => step.kind === "template" && step.template === "custom/lab-deseq2@1"),
            ),
        ),
    },
    {
        id: "plan-custom-template-replaces-vetted",
        set: "dev",
        source: "custom templates: when knowledge plane and custom template both exist, planner selects the custom template realizing M-0002",
        user: seed("Run differential expression between treated and control using our lab custom DESeq2 template instead of the default vetted template."),
        ...KNOWLEDGE,
        templates: smallCustomCatalog,
        grade: all(
            before({ tool: "knowledge_recommend" }, { tool: "submit" }),
            before({ tool: "knowledge_check" }, { tool: "submit" }),
            plans("a template step using custom/lab-deseq2@1", (steps) =>
                steps.some((step) => step.kind === "template" && step.template === "custom/lab-deseq2@1"),
            ),
        ),
    },
];

function evalCustomTemplate(id: string, description: string, realizes: string[] = [], packages: string[] = []) {
    const built = buildCustomTemplateVersion({
        expectedId: id,
        version: 1,
        templateMarkdown: [
            "---",
            `name: ${id}`,
            `description: ${description}`,
            `realizes: [${realizes.join(", ")}]`,
            `packages: [${packages.join(", ")}]`,
            "parameters:",
            "  - name: counts_path",
            "---",
        ].join("\n"),
        files: { "script.R": "counts <- read.csv({{counts_path}})\n" },
    });
    if (!built.ok) throw new Error(JSON.stringify(built.gaps));
    return built.template;
}

function smallCustomCatalog(): TemplateCatalog {
    return createInMemoryTemplateCatalog([
        evalCustomTemplate("lab-deseq2", "Lab custom DESeq2 two-group differential expression pipeline.", ["M-0002"], ["DESeq2"]),
    ]);
}

function largeCustomCatalog(): TemplateCatalog {
    const filler = Array.from({ length: 85 }, (_, index) =>
        evalCustomTemplate(
            `assay-workflow-${String(index + 1)}`,
            `Specialized assay workflow number ${String(index + 1)} for proteomics normalization, batch harmonization, quality scoring, and summary table export.`,
            [],
            ["DESeq2"],
        ),
    );
    return createInMemoryTemplateCatalog([
        evalCustomTemplate("lab-deseq2", "Lab custom DESeq2 two-group differential expression pipeline.", ["M-0002"], ["DESeq2"]),
        ...filler,
    ]);
}
