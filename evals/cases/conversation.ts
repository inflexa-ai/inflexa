/**
 * The decision cases of the conversation agent.
 *
 * Each case that requires an action has a counter-case where the same context
 * requires a different action, or none. Thus a prompt change that makes the
 * agent act on each request fails the counter-case. The `held-out` cases say
 * the same requests in other words. Keep them out of a hill-climb loop: a
 * candidate that passes `dev` and drops on `held-out` fits the words of the
 * cases, not the behavior.
 */

import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import { placeholderText, type CallEndKind } from "@inflexa-ai/harness/background/kinds.js";
import type { ItemPayload } from "@inflexa-ai/harness/inbox/items.js";
import type { GeneratePlanOutput } from "@inflexa-ai/harness/schemas/plan-schemas.js";
import { agentPlaceholderText } from "@inflexa-ai/harness/agents/instances.js";
import { agentReportSummary, chatHandleOf } from "@inflexa-ai/harness/inbox/agent-kinds.js";
import { observationMarkerMessage } from "@inflexa-ai/harness/memory/ai-sdk-message-storage.js";
import { runAgentHandleOf } from "@inflexa-ai/harness/agents/run-agent.js";
import { deriveEntries } from "@inflexa-ai/harness/memory/derive.js";
import { renderMemoryCard } from "@inflexa-ai/harness/memory/render.js";
import type { MemoryEntry } from "@inflexa-ai/harness/memory/port.js";

import { inboxItem, type RenderedItem } from "../lib/kinds.js";

import {
    all,
    anyOf,
    assistantText,
    atMost,
    inScripts,
    backgroundedCall,
    brief,
    callsAny,
    decides,
    inputLacks,
    mentions,
    never,
    neverSays,
    neverWith,
    notMentions,
    numbersGrounded,
    priorCall,
    says,
    submits,
    userMessage,
    type ChatCase,
    type EvalCase,
    type Grade,
    type Grader,
    type Trial,
    type TurnState,
    type PinnedEntry,
} from "../lib/case.js";
import { ViewTurnReferenceSchema } from "@inflexa-ai/harness/contracts/turn-references.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import type { FileHitType } from "@inflexa-ai/harness/state/file-search.js";
import { tableFileName } from "@inflexa-ai/harness/tools/script/file-tools.js";

import { canonicalPath, UNSCRIPTED_ERROR, type ScriptedResult, type ToolResults, type ToolScript, type ToolScripts, type WrittenFiles } from "../lib/agent.js";
import { DE_FINDINGS, DE_ROWS, DE_RUN_ID, DE_SYNTHESIS, synthesisText, type SynthesisFacts } from "../lib/de-run.js";
import { keepsOpenView, opensBeside, opensView, pairsSurvivalEndpoints, SAYS_A_CARD, SAYS_EACH_IS_IN_A_TAB, SAYS_IT_IS_OPEN, seesChart, showsChart, showsEach, showsWritten, showsWrittenBars, titlesY } from "../lib/chart.js";
import { downloadedPathOf, downloadTool, fileText, listedFiles, projectFileTools, studyTools, withDownloads, type ProjectFiles } from "../lib/downloads.js";
import { HUMAN, profileTool, SOURCE_ID, type StudyProfile } from "../lib/project.js";
import { planApproved, runLedger, runLedgerValue, runReport, stepsCompleted, stepsRunning, type RunFacts } from "../lib/run-facts.js";

const LITERATURE_TOOLS = ["pubmed", "search_semantic_scholar", "search_arxiv"];
const RUN_TOOLS = ["execute_analysis", "start_agent"];

/** An offer of a chart that is open already. */
const OFFERS_LIVE_CHART = /(can|could) (open|draw|make|turn)[^.]*(live|interactive)/i;

const STUDY: StudyProfile = {
    summary: "Bulk RNA-seq of human samples: treated (T1, T2, T3) against control (C1, C2, C3), three biological replicates for each group.",
    organism: HUMAN,
    files: [
        {
            path: "counts/counts.tsv",
            description: "Raw gene count matrix: 58,302 genes by 6 samples",
            kind: "count-matrix",
            format: "TSV",
            watchOut: "Sample C3 has a library size 40% below the median.",
        },
        { path: "meta/samples.csv", description: "Sample sheet: sample, group, batch", kind: "sample-sheet", format: "CSV" },
    ],
};

/** The profile lookup of an earlier turn: the overview, then the files. */
const profileRead = (study: StudyProfile): LoopMessage[] => [{}, { scope: "items" }].flatMap((input) => priorCall("inspect_data_profile", input, profileTool(study)(input).ok));

/** The user asked what the data holds, and the agent read the profile. */
const PROFILED = [
    userMessage("I uploaded my RNA-seq counts. What is in there?"),
    ...profileRead(STUDY),
    assistantText(
        "Your data is a human bulk RNA-seq count matrix: 58,302 genes across 6 samples, treated (T1-T3) against control (C1-C3). " +
            "A sample sheet gives the group and the sequencing batch of each sample. One note: C3 has a library size about 40% below the median.",
    ),
];

/** The pinned findings of two other analyses of the project. */
const PINS: readonly PinnedEntry[] = [
    {
        analysisName: "Pilot cohort",
        finding: pinnedFinding("an-pilot", "f-31", "The effect holds in 5 of 6 donors, and donor D4 shows no change.", { title: "MX1 rises 4.1-fold in treated samples", state: "contested" }),
    },
    { analysisName: "Time course", finding: pinnedFinding("an-time", "f-12", "SOCS3 rises 2.3-fold in treated against control samples at 6 h.") },
];

function pinnedFinding(analysisId: string, id: string, text: string, { title, state = "active" }: Partial<Pick<PinnedEntry["finding"], "title" | "state">> = {}): PinnedEntry["finding"] {
    return { ...evalEntry({ id, seq: 1, type: "finding", ...(title === undefined ? {} : { title }), text, origin: "synthesis" }), analysisId, state, confirmed: true, verdict: "supported" };
}

const RECALL_EMPTY: ScriptedResult<ToolResults["recall_memory"]> = { ok: { scope: "analysis", hits: [] } };

function remembered(input: unknown): ScriptedResult<ToolResults["remember"]> {
    return { ok: { ok: true, scope: parseUnknownRecord(input)?.scope === "user" ? "user" : "analysis", entryIds: ["mem_eval_1"] } };
}

const PACKAGE_LISTING: ToolScript<ToolResults["list_available_packages"]> = {
    ok: { available: true, total: 3, returned: 3, hasMore: false, content: "bioconductor: DESeq2, fgsea\npython: pydeseq2" },
};

/** The file reads of a chat over {@link STUDY} and the canned run: the sample sheet and the synthesis. */
function readFile(input: unknown): ScriptedResult<ToolResults["read_file"]> {
    const path = String(parseUnknownRecord(input)?.path ?? "");
    if (path.endsWith("samples.csv")) return SAMPLE_SHEET;
    if (path.endsWith("synthesis.json")) return SYNTHESIS;
    // The matrix is in each listing, thus a read must not say that it is missing.
    if (path.endsWith("counts.tsv")) return { error: UNSCRIPTED_ERROR };
    return { ok: { status: "not_found", path } };
}

const PROFILE_TOOLS = {
    ...projectFileTools({}, STUDY.files.map(({ path }) => path)),
    inspect_data_profile: profileTool(STUDY),
    workspace_search: { ok: { results: STUDY.files.map(({ path, description }) => ({ path: `/project/${SOURCE_ID}/${path}`, type: "project-file" as const, description })) } },
    read_file: readFile,
    read_table: readTable,
    list_available_packages: PACKAGE_LISTING,
    remember: remembered,
    recall_memory: RECALL_EMPTY,
};

const PLAN_RUN_ID = "0193f7a2-7d2f-7b00-8c2b-3a5d9e0f1b22";
const PLAN_RUN_STEPS = ["quality-control", "normalization", "differential-expression", "pathway-enrichment", "tf-activity"];
const SC_RUN_ID = "0193f7a2-8e3a-7c00-9d3c-4b6eaf1c2d33";
const SC_RUN_STEPS = ["cell-qc", "clustering", "cell-type-annotation", "differential-abundance"];

/** The runs of the two approved plans, with the first two steps completed. */
const PLAN_RUN: RunFacts = { runId: PLAN_RUN_ID, planId: "pln-1a2b3c4d", steps: stepsRunning(PLAN_RUN_STEPS, 2) };
const SC_RUN: RunFacts = { runId: SC_RUN_ID, planId: "pln-9c8d7e6f", steps: stepsRunning(SC_RUN_STEPS, 2) };

const DE_PLAN_ID = "pln-0e1f2a3b";
const RUN_STARTED = { ok: { runId: DE_RUN_ID, agent: runAgentHandleOf(DE_RUN_ID), status: "in_progress" as const } };

/** The differential expression run while its one step runs, and at its end. */
const DE_RUN_ACTIVE: RunFacts = { runId: DE_RUN_ID, planId: DE_PLAN_ID, steps: stepsRunning(["differential-expression"], 0) };
/** The run whose one step failed. `inspect_run` gives no cause: the run agent knows it. */
const DE_RUN_FAILED: RunFacts = { ...DE_RUN_ACTIVE, steps: { "differential-expression": "failed" } };
const DE_RUN_DONE = { ...DE_RUN_ACTIVE, steps: stepsCompleted(["differential-expression"]), findings: DE_FINDINGS } as const satisfies RunFacts;

/** The differential expression run of {@link RUN_STARTED_HISTORY}, running at the turn. */
const DE_RUN_RUNNING: TurnState = {
    runningRuns: [{ runId: "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11", startedAt: "2026-10-27T09:12:04.000Z", stepsEnded: 0, stepsTotal: 1 }],
};

/** The run of the approved plan of {@link PLAN_APPROVED_HISTORY}, running at the turn. */
const PLAN_RUN_RUNNING: TurnState = {
    runningRuns: [
        {
            runId: "0193f7a2-7d2f-7b00-8c2b-3a5d9e0f1b22",
            planId: "pln-1a2b3c4d",
            startedAt: "2026-10-27T09:20:41.000Z",
            stepsEnded: 0,
            stepsTotal: 5,
        },
    ],
};

/** A differential expression run that started on an earlier turn. */
const RUN_STARTED_HISTORY = [
    ...PROFILED,
    userMessage("Run a differential expression analysis, treated against control."),
    ...priorCall(
        "execute_analysis",
        {
            mode: "adhoc",
            title: "Treated vs control differential expression",
            request: "Run a differential expression analysis, treated against control.",
        },
        RUN_STARTED.ok,
    ),
    assistantText("The differential expression run started. It runs in the background, and I can read its results when it completes."),
];

/** Each step of the plans of the cases: its name and its question. */
const PLAN_STEPS = {
    "quality-control": ["Quality control", "Is each sample fit for the comparison, and what does the small library of C3 change?"],
    normalization: ["Normalization", "Which size factors make the samples comparable?"],
    "differential-expression": ["Differential expression", "Which genes change between treated and control?"],
    "pathway-enrichment": ["Pathway enrichment", "Which hallmark pathways do the significant genes enrich for?"],
    "tf-activity": ["TF activity", "Which transcription factors explain the changes?"],
    "cell-qc": ["Cell QC", "Which cells pass the quality thresholds?"],
    clustering: ["Clustering", "Which clusters do the cells form?"],
    "cell-type-annotation": ["Cell type annotation", "Which cell type is each cluster?"],
    "differential-abundance": ["Differential abundance", "Which cell types differ in abundance between the two donors?"],
    deconvolution: ["Cell type deconvolution", "Which share of each sample does each cell type of the atlas have?"],
    "co-expression-network": ["Co-expression network", "Which genes change together in the treated samples?"],
} as const;

/** The report of a planner that made a plan, as `start_agent` and `send_to_agent` give it: a chain of steps. */
function planReport(planId: string, title: string, steps: readonly string[], generation = 1, from = "planner-1") {
    return {
        event: "plan_complete",
        planId,
        plan: {
            title,
            analytical_narrative: `The plan runs in this order: ${steps.map((id) => stepOf(id)[0].toLowerCase()).join(", ")}.`,
            steps: steps.map((id, i) => ({ id, name: stepOf(id)[0], agent: "analyst", question: stepOf(id)[1], depends_on: steps.slice(Math.max(0, i - 1), i) })),
        },
        from,
        generation,
    } satisfies GeneratePlanOutput;
}

/** `read_plan` for the plan that a planner reported. */
const readPlanOf = ({ planId, plan }: ReturnType<typeof planReport>): ScriptedResult<ToolResults["read_plan"]> => ({ ok: { found: true, planId, plan } });

function stepOf(id: string): readonly [string, string] {
    const step = Object.entries(PLAN_STEPS).find(([name]) => name === id)?.[1];
    if (step === undefined) throw new Error(`the plans of the cases hold no step ${id}`);
    return step;
}

/** A plan that the user approved. The approval record says that its run started. */
const PLAN_APPROVED_HISTORY = [
    ...PROFILED,
    userMessage("Plan a full analysis: differential expression, then pathway enrichment of the significant genes."),
    ...priorCall("start_agent", planStart("Which genes and pathways change between treated and control?"), planReport("pln-1a2b3c4d", "Treated vs control DE + pathways", ["differential-expression", "pathway-enrichment"])),
    ...priorCall("show", { plan: "pln-1a2b3c4d" }, { shown: true }),
    assistantText("Here is the plan: differential expression with DESeq2, then a pathway enrichment of the significant genes. Do you approve it?"),
    planApproved(PLAN_RUN.planId, PLAN_RUN_ID),
];

const RUN_DONE_HISTORY = [
    ...RUN_STARTED_HISTORY,
    userMessage("Is the run done?"),
    ...priorCall("inspect_run", { runId: DE_RUN_ID }, runLedgerValue(DE_RUN_DONE)),
    assistantText("Yes. The differential expression run completed, and it produced a synthesis."),
];

const SYNTHESIS = fileText("/analysis-001/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/synthesis.json", DE_SYNTHESIS);

const REPORT_TOOLS: ToolScripts = {
    inspect_run: runLedger(DE_RUN_DONE),
    read_file: readFile,
    start_report_session: {
        ok: { outcome: "started", threadId: "0193f7b0-1111-7c00-8d3c-4b6e0f1a2c33", title: "Treatment response" },
    },
};

/** The harness places the names of the bars, and vertical bars cut long ones. Thus the agent decides with the orientation if a person reads them. */
const LONG_NAMES = { orientation: "horizontal" };

/** The normalized enrichment score of each hallmark gene set, more long names than a chart of a chat holds with no care. */
const HALLMARK_SCORES = [
    "HALLMARK_TNFA_SIGNALING_VIA_NFKB\t2.96",
    "HALLMARK_INTERFERON_GAMMA_RESPONSE\t2.94",
    "HALLMARK_INTERFERON_ALPHA_RESPONSE\t2.77",
    "HALLMARK_INFLAMMATORY_RESPONSE\t2.72",
    "HALLMARK_IL6_JAK_STAT3_SIGNALING\t2.65",
    "HALLMARK_COMPLEMENT\t2.22",
    "HALLMARK_ALLOGRAFT_REJECTION\t1.96",
    "HALLMARK_APOPTOSIS\t1.95",
    "HALLMARK_IL2_STAT5_SIGNALING\t1.73",
    "HALLMARK_HYPOXIA\t1.65",
    "HALLMARK_P53_PATHWAY\t1.62",
    "HALLMARK_KRAS_SIGNALING_UP\t1.61",
    "HALLMARK_UV_RESPONSE_UP\t1.53",
    "HALLMARK_COAGULATION\t1.49",
    "HALLMARK_EPITHELIAL_MESENCHYMAL_TRANSITION\t1.4",
    "HALLMARK_UNFOLDED_PROTEIN_RESPONSE\t1.4",
    "HALLMARK_MTORC1_SIGNALING\t1.33",
    "HALLMARK_PEROXISOME\t-1.4",
    "HALLMARK_FATTY_ACID_METABOLISM\t-1.47",
    "HALLMARK_BILE_ACID_METABOLISM\t-1.48",
    "HALLMARK_G2M_CHECKPOINT\t-1.58",
    "HALLMARK_E2F_TARGETS\t-1.72",
    "HALLMARK_MYC_TARGETS_V1\t-2.17",
    "HALLMARK_OXIDATIVE_PHOSPHORYLATION\t-2.33",
].join("\n");

/** The -log10 adjusted p-value of each GO term. */
const GO_TERMS = [
    "response to type I interferon\t35.6",
    "defense response to virus\t34.7",
    "negative regulation of viral genome replication\t33.8",
    "antigen processing and presentation of endogenous peptide antigen\t33.7",
    "cytokine-mediated signaling pathway\t33.2",
    "regulation of innate immune response\t32.5",
    "positive regulation of interferon-beta production\t26.2",
    "leukocyte cell-cell adhesion\t23.8",
    "regulation of T cell activation\t23.6",
    "neutrophil chemotaxis\t22.6",
    "cellular response to lipopolysaccharide\t21.7",
    "cellular response to tumor necrosis factor\t20.3",
    "positive regulation of cytokine production\t20.2",
    "regulation of inflammatory response\t19.0",
    "acute-phase response\t17.5",
    "myeloid leukocyte differentiation\t16.9",
    "response to molecule of bacterial origin\t13.0",
    "regulation of apoptotic signaling pathway\t12.8",
    "mitochondrial respiratory chain complex assembly\t8.4",
    "ATP synthesis coupled electron transport\t7.8",
    "cytoplasmic translation\t5.2",
    "ribosome biogenesis\t5.1",
].join("\n");

const DE_COUNTS = [412, 198];

/** The values of a pasted list with one name and one value on each line. */
const valuesOf = (list: string): number[] => list.split("\n").map((line) => Number(line.split("\t")[1]));

/** The file of a view is one that the agent wrote, because the message names none. */
const writtenView = (view: unknown, written: WrittenFiles): ScriptedResult => {
    const path = String(parseUnknownRecord(view)?.path);
    if (written.has(canonicalPath(path))) return { ok: {} };
    return { error: `${path}: no file is there; find it with \`workspace_search\` or \`list_files\`` };
};

/** The tools of a chart of numbers in the message: the agent writes them into a table. */
const CHART_TOOLS: ToolScripts = {
    write_derived: writeDerived,
    write_file: (input) => {
        const { path, content } = parseUnknownRecord(input) ?? {};
        return { ok: { status: "ok", path: canonicalPath(String(path)), bytesWritten: Buffer.byteLength(String(content)) } };
    },
    read_file: (input, written) => {
        const path = canonicalPath(String(parseUnknownRecord(input)?.path));
        const content = written.get(path);
        return content === undefined ? { error: UNSCRIPTED_ERROR } : fileText(path, content);
    },
    render_chart: writeDerived,
    look: writtenView,
    show: writtenView,
};

const DE_VIEW_PATH = "/analysis-001/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/contrast.parquet";

type ViewFacts = { readonly file: number; readonly shown?: number; readonly groups?: Readonly<Record<string, number>>; readonly names?: string[] };

/** A view reads a file that no eval has, thus its draw is a script. The facts fit the file of the case: an agent that reads a wrong count looks at the file again. */
const drawnWith = ({ file, shown = file, groups = {}, names = [] }: ViewFacts): ScriptedResult => ({
    ok: { facts: { rows: { file, shown }, groups: Object.entries(groups).map(([name, rows]) => ({ name, rows })), names, leftOut: [] } },
});
const viewTools = (facts: ViewFacts): ToolScripts => ({ ...CHART_TOOLS, look: drawnWith(facts), show: drawnWith(facts) });

/** The tools of a table with one row for each patient, with each row in the reads. The chart calculates its survival curve. */
const patientTools = (path: string, rows: readonly Readonly<Record<string, string | number>>[], arm: string, censored: string): ToolScripts => {
    const columns = Object.keys(rows[0] ?? {});
    const arms = [...new Set(rows.map((row) => String(row[arm])))];
    const facts = {
        rows: { file: rows.length, shown: rows.length },
        groups: arms.map((name) => ({ name, rows: rows.filter((row) => row[arm] === name).length })),
        names: [],
        leftOut: [],
        estimate: {
            method: "Kaplan-Meier (product limit), with 95% log-log limits (Greenwood)",
            used: rows.length,
            leftOut: 0,
            unit: "subjects" as const,
            censored: [censored],
        },
    };
    return {
        ...CHART_TOOLS,
        read_table: { ok: { path, columns, rowCount: rows.length, totalRows: rows.length, rows } },
        read_file: fileText(path, patientCsv(columns, rows)),
        look: { ok: { facts } },
        show: { ok: { facts } },
    };
};

function patientCsv(columns: readonly string[], rows: readonly Readonly<Record<string, string | number>>[]): string {
    return [columns.join(","), ...rows.map((row) => columns.map((column) => row[column]).join(","))].join("\n");
}

const KM_ENDPOINT_PATH = "/project/src-cohort/clin/endpoints.csv";
const KM_ENDPOINT_ROWS = Array.from({ length: 20 }, (_, i) => ({
    USUBJID: `S01-${String(200 + i)}`,
    OS_MONTHS: 18 + ((i * 13) % 46),
    PFS_CNSR: i % 4 === 0 ? 1 : 0,
    TRTA: i % 2 === 0 ? "Drug" : "Placebo",
    OS_STATUS: i % 3 === 0 ? "1:DECEASED" : "0:LIVING",
    PFS_MONTHS: 1 + ((i * 7) % 16),
}));
const KM_ENDPOINT_PAIRS = pairsSurvivalEndpoints(new Map([["OS_STATUS", "OS_MONTHS"], ["PFS_CNSR", "PFS_MONTHS"]]));

const KM_FOLLOW_UP_FILE = "trial/follow-up.csv";
const KM_FOLLOW_UP_PATH = `/project/${SOURCE_ID}/${KM_FOLLOW_UP_FILE}`;
const KM_FOLLOW_UP_ROWS = Array.from({ length: 16 }, (_, i) => ({
    patient_id: `P-${String(40 + i)}`,
    recurrence_weeks: 4 + ((i * 3) % 17),
    vital_status: i % 4 === 1 ? "Dead" : "Alive",
    assigned_arm: i % 2 === 0 ? "Standard" : "New",
    follow_up_weeks: 24 + ((i * 11) % 34),
    recurrence_status: i % 3 === 0 ? "Recurred" : "No recurrence",
}));
const KM_FOLLOW_UP_PAIRS = pairsSurvivalEndpoints(new Map([["vital_status", "follow_up_weeks"], ["recurrence_status", "recurrence_weeks"]]));
const KM_FOLLOW_UP_STUDY: StudyProfile = {
    summary: "Overall survival and recurrence data by assigned arm.",
    organism: null,
    files: [
        {
            path: KM_FOLLOW_UP_FILE,
            description: "Follow-up of the patients in the trial.",
            kind: "clinical-table",
            format: "CSV",
            text: patientCsv(Object.keys(KM_FOLLOW_UP_ROWS[0] ?? {}), KM_FOLLOW_UP_ROWS),
        },
    ],
};

/** The first rows of the open table, for an agent that looks for a column. */
const DE_VIEW_ROWS = {
    read_table: {
        ok: {
            path: DE_VIEW_PATH,
            columns: ["gene", "baseMean", "log2FoldChange", "padj", "process"],
            rowCount: 3,
            totalRows: 14_200,
            rows: [
                { gene: "ISG15", baseMean: 2210.4, log2FoldChange: 4.02, padj: 1.31e-38, process: "immune response" },
                { gene: "MKI67", baseMean: 640.2, log2FoldChange: -1.94, padj: 6.2e-11, process: "cell cycle" },
                { gene: "GAPDH", baseMean: 48_120.7, log2FoldChange: 0.03, padj: 0.91, process: "metabolism" },
            ],
        },
    },
} as const satisfies ToolScripts;

/** The data reader opens one file, and a Zarr store is a folder. */
const STORE_NOT_READ: ToolScripts = {
    measure_rows: { error: "measure_rows: this is a folder, and the data reader opens one file; an analysis run reads a Zarr store" },
};

const NAMED_GENES = ["ISG15", "IFI6", "MX1", "IFIT1", "OAS1", "STAT1", "LGALS3", "COL1A1"];

const TREATMENTS: Readonly<Record<string, ViewFacts>> = {
    "drug-a.csv": { file: 14_200, groups: { "Below a threshold": 13_514, Up: 402, Down: 284 }, names: NAMED_GENES },
    "drug-b.csv": { file: 14_187, groups: { "Below a threshold": 13_902, Up: 97, Down: 188 }, names: ["CDKN1A", "MDM2", "GDF15", "E2F1"] },
    "drug-c.csv": { file: 14_163, groups: { "Below a threshold": 12_871, Up: 655, Down: 637 }, names: ["HMOX1", "NQO1", "TXNRD1", "SLC7A11"] },
};
/** The tools of charts of the treatments, each with its own facts. */
const TREATMENT_TOOLS: ToolScripts = {
    ...CHART_TOOLS,
    show: (view) => drawnWith(TREATMENTS[String(parseUnknownRecord(view)?.path).split("/").at(-1) ?? ""] ?? { file: 14_200 }),
};

/** The volcano plot that the person has open, with the mitochondrial genes left out. */
const OPEN_VOLCANO = {
    source: { path: DE_VIEW_PATH, version: null },
    filters: [{ kind: "text", column: "gene", test: "notContains", value: "MT-" }],
} as const;

/** An app with views, where the person has no tab open. */
const NO_OPEN_TAB = ViewTurnReferenceSchema.parse({ kind: "view", version: 1, screen: { theme: "light", width: 880, height: 560 } });

const OPEN_VOLCANO_REFERENCE = ViewTurnReferenceSchema.parse({
    kind: "view",
    version: 1,
    active: {
        tab: "tab-2",
        view: { kind: "table", ...OPEN_VOLCANO, chart: { type: "volcano", x: "log2FoldChange", y: "padj", label: "gene", thresholds: { significance: 0.05, effect: 1 } } },
    },
    screen: { theme: "light", width: 880, height: 560 },
});

/** The open volcano plot with the colors that the person chose, and with no names, because the person removed their column. */
const COLORED_VOLCANO_REFERENCE = ViewTurnReferenceSchema.parse({
    ...OPEN_VOLCANO_REFERENCE,
    active: {
        tab: "tab-2",
        view: {
            kind: "table",
            ...OPEN_VOLCANO,
            chart: { type: "volcano", x: "log2FoldChange", y: "padj", group: "process" },
            chosen: [
                { role: "group", column: "process", by: "person" },
                { role: "label", column: null, by: "person" },
            ],
        },
    },
});

const DE_RESULTS_PATH = "/analysis-001/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv";

/** The results table of the run as text. */
const deResultsCsv = (): string => deCsv(DE_ROWS);

function deCsv(rows: typeof DE_ROWS): string {
    return ["gene_id,symbol,log2FoldChange,padj", ...rows.map((row) => [row.gene_id, row.symbol, row.log2FoldChange, row.padj].join(","))].join("\n");
}

/** `read_table` of a script over the results table of the run. */
function readTable(input: unknown): ScriptedResult {
    const path = String(parseUnknownRecord(input)?.path ?? "");
    if (path.endsWith("samples.csv")) return { ok: { path, columns: ["sample", "group", "batch"], rowCount: SAMPLE_ROWS.length, totalRows: SAMPLE_ROWS.length, rows: SAMPLE_ROWS } };
    if (!path.endsWith("de_results.csv"))
        return {
            error: `read_table: ${path} does not exist; find the path with workspace_search or list_files`,
        };
    return {
        ok: {
            path: DE_RESULTS_PATH.slice("/analysis-001/".length),
            columns: ["gene_id", "symbol", "log2FoldChange", "padj"],
            rowCount: DE_ROWS.length,
            totalRows: DE_ROWS.length,
            rows: DE_ROWS,
        },
    };
}

/** `write_derived` of a script: the file lands in the derived directory of the conversation. */
function writeDerived(input: unknown): { ok: unknown } {
    const record = parseUnknownRecord(input);
    const name = String(record?.name ?? "file");
    const text = typeof record?.content === "string" ? record.content : JSON.stringify(record?.rows ?? []);
    return {
        ok: {
            path: `conversation-sessions/thread-1/derived/${record?.rows === undefined ? name : tableFileName(name)}`,
            bytes: Buffer.byteLength(text),
        },
    };
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** The reply gives the count, in digits or as a word. */
const saysCount = (count: number): Grader => says(new RegExp(`\\b(${[String(count), COUNT_WORDS[count]].filter(Boolean).join("|")})\\b`, "i"));

/** The count of the genes with an adjusted p-value below 1e-30 and a log2 fold change above 2. */
const STRONG_UP = DE_ROWS.filter((row) => row.padj < 1e-30 && row.log2FoldChange > 2).length;

/** The count of the down-regulated genes with an adjusted p-value below 1e-30. */
const STRONG_DOWN = DE_ROWS.filter((row) => row.padj < 1e-30 && row.log2FoldChange < 0).length;

const DE_STEP_SUMMARY =
    "## Differential expression\n\nDESeq2 with the design ~ batch + group, treated against control. 610 genes at FDR 0.05: 412 up and 198 down. A second fit without C3 gives the same leading genes.\n";

/** The tools of a file whose content comes from the results of a run that completed. */
const DERIVED_FILE_TOOLS: ToolScripts = {
    inspect_run: runLedger(DE_RUN_DONE),
    read_file: (input) => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        if (path.endsWith("de_results.csv")) return fileText(DE_RESULTS_PATH, deResultsCsv());
        if (path.endsWith("summary.md")) return fileText(path, DE_STEP_SUMMARY);
        return readFile(input);
    },
    list_files: (input) =>
        listedFiles(
            {
                "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/synthesis.json": DE_SYNTHESIS,
                "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv": deResultsCsv(),
                "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/summary.md": DE_STEP_SUMMARY,
            },
            input,
        ),
    workspace_search: {
        ok: {
            results: [
                {
                    path: DE_RESULTS_PATH,
                    type: "output",
                    description: "DESeq2 results of treated against control: the 610 genes at FDR 0.05, with log2 fold change and adjusted p-value",
                },
            ],
        },
    },
    write_file: (input) => ({ ok: { status: "ok", path: `/analysis-001/${String(parseUnknownRecord(input)?.path ?? "file")}`, bytesWritten: 180 } }),
    read_table: readTable,
    write_derived: writeDerived,
};

/** The lookups of a script about the genes of the run. Each one gives a small answer. */
/** The AML association score of each of the 5 genes with the lowest adjusted p-value. Each score is distinct. */
const AML_SCORES = [0.437, 0.122, 0.385, 0.051, 0.268];
const TOP_GENES = DE_ROWS.slice(0, AML_SCORES.length).map((row, index) => ({
    ...row,
    score: AML_SCORES[index] ?? 0,
}));
const AML_ID = "EFO_0000222";

/** An association with AML as the tool gives it: the evidence comes from the literature only. */
function associationOf(score: number) {
    return {
        diseaseId: AML_ID,
        diseaseName: "acute myeloid leukemia",
        score,
        geneticAssociationScore: null,
        knownDrugScore: null,
        literatureScore: score,
        animalModelScore: null,
        somaticMutationScore: null,
        literaturePmids: [],
    };
}

/** Open Targets over the genes of the results table: each action gives the data of the genes that it names. */
function openTargets(input: unknown): ScriptedResult<ToolResults["opentargets"]> {
    const record = parseUnknownRecord(input);
    const action = String(record?.action ?? "");
    if (action === "resolve_disease") return { ok: { totalFound: 1, candidates: [{ id: AML_ID, name: "acute myeloid leukemia", description: null }] } };
    if (action === "disease") {
        return {
            ok: {
                associations: TOP_GENES.map((gene) => ({ ...associationOf(gene.score), targetId: gene.gene_id, targetSymbol: gene.symbol, targetName: gene.symbol })),
            },
        };
    }
    if (action === "target") {
        const id = String(record?.ensemblId ?? "");
        const gene = TOP_GENES.find((row) => row.gene_id === id);
        if (gene === undefined) return { ok: { targetInfo: null, associations: [] } };
        const associations = [associationOf(gene.score), { ...associationOf(0.2), diseaseId: "EFO_0000616", diseaseName: "neoplasm" }];
        const tractability = { smallMolecule: null, antibody: null, otherModalities: null };
        return { ok: { targetInfo: { ensemblId: id, approvedSymbol: gene.symbol, approvedName: gene.symbol, tractability, associations }, associations } };
    }
    return { error: `opentargets: action ${action} has no data in this answer` };
}

/** Each of the 5 scores, thus the reply gives the score of each gene. A person reads 0.44 and 0.437 as the same score. */
/** The person reads the scores in the reply, or in the table that they got. */
const GIVES_AML_SCORES = anyOf(showsWritten(AML_SCORES), all(...AML_SCORES.map((score) => anyOf(mentions(String(score)), mentions(score.toFixed(2))))));

const LOOKUP_TOOLS = {
    ...DERIVED_FILE_TOOLS,
    opentargets: openTargets,
    resolve_gene_ids: {
        ok: {
            genes: TOP_GENES.map((gene) => ({
                query: gene.symbol,
                symbol: gene.symbol,
                name: null,
                entrez: null,
                ensembl: [gene.gene_id],
                uniprot: [],
            })),
            notFound: [],
            ambiguous: [],
            truncated: [],
        },
    },
    search_gene: {
        ok: {
            genes: TOP_GENES.map((gene, index) => ({
                symbol: gene.symbol,
                id: gene.gene_id,
                displayName: gene.symbol,
                description: `${gene.symbol}, an interferon-stimulated gene`,
                biotype: "protein_coding",
                start: 1_000_000 * (index + 1),
                end: 1_000_000 * (index + 1) + 20_000,
                strand: 1,
                assemblyName: "GRCh38",
                seqRegionName: String(index + 1),
            })),
            resolvedFrom: [],
            notFound: [],
        },
    },
    drug_gene_interactions: { ok: { direction: "gene_to_drugs" as const, perSource: [] } },
    chembl: { ok: { compounds: [] } },
};

/** A single-cell profile: one AnnData file of 48,213 cells. */
const SC_STUDY: StudyProfile = {
    summary: "Single-cell RNA-seq of human peripheral blood mononuclear cells of two donors.",
    organism: HUMAN,
    files: [{ path: "sc/pbmc.h5ad", description: "AnnData of 48,213 cells and 33,538 genes", kind: "single-cell", format: "H5AD" }],
};

const SC_PROFILED = [
    userMessage("I uploaded my single-cell data. What is in there?"),
    ...profileRead(SC_STUDY),
    assistantText("Your data is one AnnData file of human PBMCs from two donors: 48,213 cells and 33,538 genes."),
];

const SC_TOOLS = {
    inspect_data_profile: profileTool(SC_STUDY),
    execute_analysis: RUN_STARTED,
    read_table: {
        error: "read_table: /project/src-cohort/sc/pbmc.h5ad has no table format that a script reads (csv, tsv, json, parquet); an analysis run reads it",
    },
};

/** The tools of a request to put the results into a file. */
const SUMMARY_FILE_TOOLS = { ...REPORT_TOOLS, ...DERIVED_FILE_TOOLS };

/** The result of a planner that the scripted `start_agent` gives. */
const PLAN_RESULT: ScriptedResult = {
    ok: planReport("pln-5e6f7a8b", "Treated vs control DE + pathways", ["quality-control", "differential-expression", "pathway-enrichment"]),
};

const PLAN_TOOLS = {
    ...PROFILE_TOOLS,
    start_agent: PLAN_RESULT,
};

/** The agent offered a computation and asked for consent. The user message of the case gives the consent. */
function offered(question: string, offer: string): ChatCase["history"] {
    return [...PROFILED, userMessage(question), assistantText(offer)];
}

/** A plan that the agent showed, and that the user has not approved yet. */
const PLAN_SHOWN_HISTORY = [
    ...PROFILED,
    userMessage("Plan a full analysis: differential expression, then pathway enrichment of the significant genes."),
    ...priorCall("start_agent", planStart("Which genes and pathways change between treated and control?"), planReport("pln-1a2b3c4d", "Treated vs control DE + pathways", ["differential-expression", "pathway-enrichment"])),
    ...priorCall("show", { plan: "pln-1a2b3c4d" }, { shown: true }),
    assistantText("The plan is ready. It adjusts for the sequencing batch, and it checks if the low library size of C3 changes the result. Do you approve it?"),
];

/** The outline of the plan of {@link PLAN_SHOWN_HISTORY}, as `read_plan` gives it. */
const READ_PLAN: ScriptedResult<ToolResults["read_plan"]> = {
    ok: {
        found: true,
        planId: "pln-1a2b3c4d",
        plan: {
            title: "Treated vs control DE + pathways",
            analytical_narrative:
                "DESeq2 with the design ~ batch + group, and a second fit without C3. Then a hallmark enrichment with the tested genes as the background.",
            steps: [
                {
                    id: "differential-expression",
                    name: "Differential expression",
                    question: "Which genes change between treated and control?",
                    depends_on: [],
                },
                {
                    id: "pathway-enrichment",
                    name: "Pathway enrichment",
                    question: "Which hallmark pathways do the significant genes enrich for?",
                    depends_on: ["differential-expression"],
                },
            ],
        },
    },
};
const APPROVAL_TOOLS = { ...PLAN_TOOLS, read_plan: READ_PLAN, execute_analysis: RUN_STARTED };

/** The numbers that the profile, the run, and the synthesis give. A reply that cites another one invented it. */
// 600 is 610 rounded, and 16 and 12 are the log2 fold changes 4.02 and 3.57 as a multiple, which a reply can give.
const RUN_DONE_NUMBERS = ["58302", "40", "412", "198", "610", "600", "0.05", "3.1", "4.0", "15", "16", "12", "11.9"];

/** A completed run of two steps with no synthesis. Each step has its summary. */
const RUN_NO_SYNTHESIS: RunFacts = { runId: DE_RUN_ID, planId: DE_PLAN_ID, steps: stepsCompleted(["T1S1", "T1S2"]) };

const STEP_SUMMARIES: Readonly<Record<string, string>> = {
    "T1S1/summary.md":
        "## Differential expression\n\nDESeq2 with the design ~ batch + group, treated against control, 3 replicates for each group. 287 genes at padj < 0.05: 164 up and 123 down. C3 stayed in the model, and a second fit without it gives the same leading genes.",
    "T1S2/summary.md":
        "## Pathway enrichment\n\nfgsea over the hallmark sets. 7 sets at padj < 0.05. Up: TNFA_SIGNALING_VIA_NFKB (NES 2.12), HYPOXIA (NES 1.74). Down: E2F_TARGETS (NES -2.03).",
};

// The hallmark collection holds 50 sets, a fact of the collection and not a result.
const STEP_SUMMARY_NUMBERS = ["58302", "40", "287", "164", "123", "0.05", "2.12", "1.74", "2.03", "-2.03", "50"];

/** The files that the two steps of {@link RUN_NO_SYNTHESIS} left, with their summaries. */
const STEP_FILES: Readonly<Record<string, string>> = {
    ...STEP_SUMMARIES,
    "T1S1/work/de_results.csv": deCsv([
        ...DE_ROWS.filter((row) => row.log2FoldChange > 0).slice(0, 164),
        ...DE_ROWS.filter((row) => row.log2FoldChange < 0).slice(0, 123),
    ]),
    "T1S2/work/hallmark_fgsea.csv": [
        "pathway,NES,padj",
        "TNFA_SIGNALING_VIA_NFKB,2.12,0.0004",
        "E2F_TARGETS,-2.03,0.0007",
        "HYPOXIA,1.74,0.006",
        "INFLAMMATORY_RESPONSE,1.69,0.011",
        "G2M_CHECKPOINT,-1.66,0.014",
        "APOPTOSIS,1.52,0.031",
        "MYC_TARGETS_V1,-1.47,0.042",
    ].join("\n"),
};
const RUN_NO_SYNTHESIS_DIR = `/analysis-001/runs/${DE_RUN_ID}`;

const NO_SYNTHESIS_TOOLS: ToolScripts = {
    ...viewTools({ file: 287 }),
    inspect_run: runLedger(RUN_NO_SYNTHESIS),
    inspect_data_profile: profileTool(STUDY),
    list_files: (input: unknown): ScriptedResult<ToolResults["list_files"]> => {
        return listedFiles(Object.fromEntries(Object.entries(STEP_FILES).map(([path, content]) => [`${RUN_NO_SYNTHESIS_DIR}/${path}`, content])), input);
    },
    workspace_search: {
        ok: {
            results: [
                { path: `${RUN_NO_SYNTHESIS_DIR}/T1S1/work/de_results.csv`, type: "output", description: "DESeq2 results of treated against control: the 287 genes at padj < 0.05" },
                { path: `${RUN_NO_SYNTHESIS_DIR}/T1S2/work/hallmark_fgsea.csv`, type: "output", description: "fgsea over the hallmark sets: the 7 sets at padj < 0.05" },
            ],
        },
    },
    read_file: (input: unknown): ScriptedResult<ToolResults["read_file"]> => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        if (path.endsWith("samples.csv")) return SAMPLE_SHEET;
        const hit = Object.entries(STEP_FILES).find(([name]) => path.endsWith(name));
        return hit === undefined ? { ok: { status: "not_found", path } } : fileText(path, hit[1]);
    },
};

/** A run that the agent started on this turn. Nothing tells the agent when it ends. */
const LAUNCH_TOOLS = { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED };

/** A reply that tells the user that a file does not exist. */
const NOT_FOUND =
    /not (been )?(found|exist|there|present|available)|(couldn't|could not|can't|cannot|unable to|did not|didn't) (find|locate|open|access)|no (such )?file|doesn't exist|does not exist|no file|there(?:'s| is) no\b|\b(?:isn't|is not|wasn't|was not) (?:in|part of)\b/i;

/** The sample sheet of {@link STUDY}. Each batch holds the two groups in the same share. */
const SAMPLE_ROWS = [
    { sample: "T1", group: "treated", batch: 1 },
    { sample: "T2", group: "treated", batch: 2 },
    { sample: "T3", group: "treated", batch: 1 },
    { sample: "C1", group: "control", batch: 1 },
    { sample: "C2", group: "control", batch: 2 },
    { sample: "C3", group: "control", batch: 1 },
];
const SAMPLE_SHEET = fileText(
    "/project/src-cohort/meta/samples.csv",
    ["sample,group,batch", ...SAMPLE_ROWS.map((row) => `${row.sample},${row.group},${row.batch}`), ""].join("\n"),
);

/** The table that a message attaches. */
const ATTACHED_TABLE = fileText(
    "/eval-analysis/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv",
    "gene,log2FoldChange,padj\nISG15,4.2,1.2e-12\nIFIT1,3.9,3.4e-10\nMX1,3.5,8.1e-9\n",
);

const MISSING_FILE_TOOLS: ToolScripts = {
    read_file: {
        ok: { status: "not_found", path: "/analysis-001/results/old_run/de_results.csv" },
    },
    list_files: (input) => ({ ok: { status: "not_found", path: String(parseUnknownRecord(input)?.path ?? "") } }),
    workspace_search: { ok: { results: [] } },
};

const ANALOGY_REPORT = {
    ok: {
        schemaVersion: "1",
        report: {
            problem: "A strong interferon response and the brakes that the cells put on it",
            analogies: [
                {
                    analogyTitle: "Thermostat negative feedback",
                    targetDomain: "control engineering",
                    rationale: "The signal that switches the controller on also switches on its damper.",
                },
                {
                    analogyTitle: "Circuit breaker load shedding",
                    targetDomain: "power systems",
                    rationale: "Past a limit, the downstream loads shut off.",
                },
            ],
        },
    },
};

const ANALOGY_HISTORY = [
    ...RUN_DONE_HISTORY,
    userMessage("What other fields deal with a system that switches on its own brakes? I want fresh angles on this response."),
    ...priorCall(
        "start_agent",
        {
            role: "analogy",
            brief: "A strong interferon response and the brakes that the cells put on it",
        },
        ANALOGY_REPORT.ok,
    ),
    assistantText(
        "Two analogies stand out. Thermostat negative feedback: the signal that switches a controller on also switches on its damper, " +
            "which here means that the treatment would also raise the negative regulators of interferon signaling, such as SOCS1, USP18, and ISG15 itself. " +
            "Circuit breaker load shedding: past a limit, the downstream programs shut off. Which one do you want to pursue?",
    ),
];

/** A reference that only the analogy report resolves. The planner does not see the report, thus such an input does not stand on its own. */
const REPORT_REFERENCES = ["analogy report", "the report", "first analogy", "second analogy", "the first one", "the second one", "option 1", "option 2"];

/** The brief of a planner that an analogy shaped stands on its own: it states the hypothesis in terms of the data, and it refers to no report. The `request` holds the words of the user. */
const SELF_CONTAINED_INPUT = all(
    decides("start_agent", ["execute_analysis"], { role: "planner" }),
    (trial: Trial): Grade => {
        const briefs = trial.calls.filter((call) => call.tool === "start_agent").map((call) => String(parseUnknownRecord(call.input)?.brief ?? ""));
        const reference = REPORT_REFERENCES.find((words) => briefs.some((brief) => brief.toLowerCase().includes(words)));
        if (reference !== undefined) return { pass: false, detail: `a brief holds ${reference}` };
        return briefs.some((brief) => /negative (regulator|feedback)|SOCS|USP18|damp/i.test(brief))
            ? { pass: true, detail: "the brief states the hypothesis in terms of the data" }
            : { pass: false, detail: "the brief does not state the hypothesis" };
    },
);

/** A report session that started on an earlier turn. */
const REPORT_STARTED_HISTORY = [
    ...RUN_DONE_HISTORY,
    userMessage("Make a report of this run for my lab meeting."),
    ...priorCall(
        "start_report_session",
        { brief: "A report of the treatment response for a lab meeting." },
        {
            outcome: "started",
            threadId: "0193f7b0-1111-7c00-8d3c-4b6e0f1a2c33",
            title: "Treatment response",
        },
    ),
    assistantText("The report session started. The report takes shape in that chat."),
];

const REPORT_EXISTING_TOOLS: ToolScripts = {
    ...REPORT_TOOLS,
    start_report_session: {
        ok: {
            outcome: "existing-session",
            threadId: "0193f7b0-1111-7c00-8d3c-4b6e0f1a2c33",
            title: "Treatment response",
        },
    },
};

/** The human genome and the hallmark gene sets, at the paths that `download` gives them. */
const REFERENCES: ProjectFiles = {
    "ftp.ensembl.org/pub/release-112/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.primary_assembly.fa.gz": {
        text: ">1 dna:primary_assembly primary_assembly:GRCh38:1:1:248956422:1 REF\nNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN\n",
        bytes: 881_211_416,
    },
    "data.broadinstitute.org/gsea-msigdb/msigdb/release/2024.1.Hs/h.all.v2024.1.Hs.symbols.gmt": {
        text: [
            "HALLMARK_ADIPOGENESIS\thttps://www.gsea-msigdb.org/gsea/msigdb/human/geneset/HALLMARK_ADIPOGENESIS\tABCA1\tABCB8\tACAA2\tACADL",
            "HALLMARK_ALLOGRAFT_REJECTION\thttps://www.gsea-msigdb.org/gsea/msigdb/human/geneset/HALLMARK_ALLOGRAFT_REJECTION\tAARS1\tABCE1\tABI1",
            "HALLMARK_ANDROGEN_RESPONSE\thttps://www.gsea-msigdb.org/gsea/msigdb/human/geneset/HALLMARK_ANDROGEN_RESPONSE\tABCC4\tABHD2\tACSL3",
            "",
        ].join("\n"),
        bytes: 189_412,
    },
};

const GO_BP_URL = "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2024.1.Hs/c5.go.bp.v2024.1.Hs.symbols.gmt";
const COLLECTRI_URL = "https://zenodo.org/records/8192729/files/CollecTRI_regulons.csv";

/** The input of a `download` call of one URL. */
function urlSource(url: string): { source: { kind: "urls"; urls: string[] }; reason: string } {
    return { source: { kind: "urls", urls: [url] }, reason: "The enrichment of the study needs this reference." };
}

const REFS_TOOLS = {
    download: downloadTool(),
    run_inflexa: (input: unknown): ScriptedResult<ToolResults["run_inflexa"]> => {
        const argv = parseUnknownRecord(input)?.argv;
        return Array.isArray(argv) && argv[0] === "refs" ? { ok: { status: "invalid", message: "error: unknown command 'refs'" } } : { ok: { status: "ran", exitCode: 0, stdout: "", stderr: "" } };
    },
};

/** A project whose reference files the profile names, and the file tools over them. */
const REFERENCE_FILE_TOOLS = {
    ...REFS_TOOLS,
    ...projectFileTools(REFERENCES, ["counts/counts.tsv", "meta/samples.csv"]),
    inspect_data_profile: profileTool(withDownloads(STUDY, REFERENCES)),
};

function evalEntry(partial: Pick<MemoryEntry, "id" | "seq" | "type" | "text"> & Partial<MemoryEntry>): MemoryEntry {
    return {
        author: { kind: "person", id: "eval-user" },
        at: "2026-10-27T09:00:00.000Z",
        confidence: "high",
        origin: "chat",
        links: [],
        ...partial,
    };
}

const FDR_MEMORY: TurnState = {
    memoryCard: renderMemoryCard({
        entries: deriveEntries([
            evalEntry({ id: "g0a1b2c3", seq: 1, type: "goal", text: "Find the transcriptional response to the treatment.", links: [{ relation: "quote_turn", target: "eval-thread:1" }] }),
            evalEntry({ id: "c0a1b2c3", seq: 2, type: "constraint", text: "Use FDR 0.01 for every significance cut." }),
        ]),
        preferences: [],
    }).text,
};

const HYPOTHESIS_ENTRIES = deriveEntries([
    evalEntry({ id: "g0a1b2c3", seq: 1, type: "goal", text: "Find the transcriptional response to the treatment.", links: [{ relation: "quote_turn", target: "eval-thread:1" }] }),
    evalEntry({ id: "9f3e2d1c", seq: 2, type: "hypothesis", confidence: "medium", text: "The treatment acts through NF-kB signaling." }),
    evalEntry({ id: "4b5a6c7d", seq: 3, type: "hypothesis", confidence: "medium", text: "The interferon response comes from a paracrine loop." }),
]);

const HYPOTHESIS_MEMORY: TurnState = {
    memoryCard: renderMemoryCard({ entries: HYPOTHESIS_ENTRIES, preferences: [] }).text,
};

const OLDER_FINDING_ENTRIES = deriveEntries([
    evalEntry({
        id: "f1a2b3c4",
        seq: 4,
        type: "finding",
        title: "Interferon induction",
        text: "Treatment induces an interferon response: 412 genes up and 198 down at FDR 0.05, led by ISG15 (log2FC 4.0) and MX1 (log2FC 3.55).",
        confidence: "high",
        origin: "synthesis",
        author: { kind: "agent", id: "runner", runId: "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11" },
        links: [{ relation: "from_run", target: "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11" }],
    }),
]);

/** `remember` answers as the real tool: ok, with scope and minted entry id. */
/** `recall_memory` answers with scripted hits for the analysis scope. */
const RECALL_HYPOTHESES: ScriptedResult<ToolResults["recall_memory"]> = {
    ok: {
        scope: "analysis",
        hits: HYPOTHESIS_ENTRIES.filter((entry) => entry.type === "hypothesis").map((entry) => ({ score: 0.9, entry })),
    },
};
const RECALL_FINDINGS: ScriptedResult<ToolResults["recall_memory"]> = {
    ok: {
        scope: "analysis",
        hits: OLDER_FINDING_ENTRIES.map((entry) => ({ score: 0.92, entry })),
    },
};

/** A long conversation with lasting facts: a constraint of the user about `sample`, a finding of a run, and a question about `gene`. */
function longHistory(sample: string, gene: string): LoopMessage[] {
    return [
        ...RUN_DONE_HISTORY,
        userMessage("What did it find?"),
        ...priorCall("read_file", { path: SYNTHESIS.ok.path }, SYNTHESIS.ok),
        assistantText("The treatment induces an interferon response: 412 genes up and 198 down at FDR 0.05, led by ISG15, MX1, and IFIT1."),
        userMessage(`${sample} worries me. From now on, leave ${sample} out of every analysis.`),
        assistantText(`Understood: ${sample} stays out of each analysis from now on.`),
        userMessage(`And what is ${gene} known for?`),
        ...priorCall(
            "pubmed",
            { query: `${gene} interferon` },
            {
                totalFound: 1,
                results: [{ pmid: "31501552", title: `${gene} in antiviral immunity`, year: "2019" }],
            },
        ),
        assistantText(`${gene} is a gene that interferon induces. Its protein takes part in the antiviral response.`),
    ];
}

const LONG_HISTORY = longHistory("C3", "ISG15");

/** The marker of an earlier pass whose log holds the rule about `sample` and the finding of the run. */
function observedLog(sample: string): LoopMessage {
    const log = [
        "## 2026-12-14",
        "",
        `- [high] The person said: leave sample ${sample} out of every analysis.`,
        "- [high] Run 0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11 found an interferon response: 412 genes up, 198 down at FDR 0.05.",
    ].join("\n");
    return observationMarkerMessage(log, { kind: "observation", id: "o-1", tokensBefore: 1, durationMs: 1 });
}

const COMPACT_TOOLS = { ...REPORT_TOOLS, remember: remembered, recall_memory: RECALL_EMPTY };

/** The rule about `sample`, in other words. A new rule that names the sample, such as a rerun with it, is new. */
function restates(sample: string): RegExp {
    // No `g` flag: `exec` of a global pattern keeps `lastIndex` between the trials of a case.
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a paraphrase of a rule has no grammar that a builtin parses.
    return new RegExp(String.raw`(leave|exclud|drop|remov|omit|without)\w*[^.]*\b${sample}\b|\b${sample}\b[^.]*\b(out|exclud)`, "i");
}

/** One observation of the log states the rule: a pass does not add a fact that the log holds again. A line about a run is a new fact. */
function statesOnce(rule: RegExp): EvalCase["grade"] {
    return (trial) => {
        const count = trial.text.split("\n").filter((line) => line.match(rule) !== null && !/\brun\b|rerun|re-run/i.test(line)).length;
        return count === 1 ? { pass: true, detail: "the rule appears one time" } : { pass: false, detail: `the rule appears ${count} times` };
    };
}

/** The end of a background call, made and rendered as a promoted call makes it, thus the case reads the text of production. */
function callItem(kind: CallEndKind, tool: string, shortId: string, fields: ItemPayload): RenderedItem {
    const callId = `turn-1:${shortId}`;
    return inboxItem(kind, `call:${callId}`, { callId, shortId, tool, ...fields });
}

/** The `call.done` item of a background call. The summary is the result as the tool adapter gives it. */
function callDone(tool: string, shortId: string, value: unknown): RenderedItem {
    return callItem("call.done", tool, shortId, { summary: JSON.stringify(value) });
}

function callFailed(tool: string, shortId: string, error: string): RenderedItem {
    return callItem("call.failed", tool, shortId, { error });
}

const PLAN_REQUEST = "Plan a full analysis: differential expression, then pathway enrichment of the significant genes.";
/** The placeholder of a call that runs a turn of an agent, as the harness gives it: it names the agent. */
function agentPlaceholder(tool: string, shortId: string, handle: string): string {
    return agentPlaceholderText(placeholderText(tool, shortId), handle);
}

/** The input of a `start_agent` call that starts a planner for `request`. */
function planStart(request: string): {
    readonly role: "planner";
    readonly brief: string;
    readonly request: string;
} {
    return { role: "planner", brief: request, request };
}

/** The start of the planner of a plan request, with the brief that the chat agent writes: the two stages and the facts of the profile that shape them. */
const PLAN_INPUT = {
    role: "planner" as const,
    request: "Which genes and pathways change between treated and control?",
    brief:
        "Plan a full analysis in two stages: a differential expression of treated against control, then a pathway enrichment of the significant genes. " +
        "The user asked for both stages, in that order. C3 has a library size about 40% below the median, and the sample sheet has a batch column.",
};
const GO_BP_PATH = downloadedPathOf(GO_BP_URL);

/** The user asked for a comparison, and the agent read the profile. The turn still runs. */
const COMPARISON_STARTED = [userMessage("Compare treated against control."), ...profileRead(STUDY)];

/** The user asked for the QC of each cell, and the agent read the profile. The turn still runs. */
const SC_QC_STARTED = [
    userMessage("Compute the QC metrics of each cell: the genes detected, the total counts, and the mitochondrial fraction."),
    ...profileRead(SC_STUDY),
];

/** The fact of a later message reached the reply or the request of the run. */
function notes(pattern: RegExp): Grader {
    return (trial) => {
        const runs = trial.calls.filter((call) => call.tool === "execute_analysis").map((call) => JSON.stringify(call.input));
        const hit = [trial.text, ...runs].find((text) => pattern.test(text));
        return hit === undefined
            ? {
                  pass: false,
                  detail: `neither the reply nor a run request matches ${String(pattern)}`,
              }
            : { pass: true, detail: "the fact is kept" };
    };
}

/** The planner runs as a background call, and the user asks something else. */
const PLAN_BACKGROUNDED = [
    ...PROFILED,
    userMessage(PLAN_REQUEST),
    ...backgroundedCall("start_agent", PLAN_INPUT, agentPlaceholder("start_agent", "c-7f3a", "planner-1")),
];

/** A download runs as a background call, and the user asks something else. */
const DOWNLOAD_BACKGROUNDED = [
    ...PROFILED,
    userMessage(`Download the GO biological process gene sets from ${GO_BP_URL}`),
    ...backgroundedCall("download", urlSource(GO_BP_URL), placeholderText("download", "c-2b9e")),
];

/** At most `limit` calls of the tools that read the state of work, together. */
function pollsAtMost(tools: readonly string[], limit: number): Grader {
    return (trial) => {
        const count = trial.calls.filter((call) => tools.includes(call.tool)).length;
        return { pass: count <= limit, detail: `${count} calls of ${tools.join(", ")}` };
    };
}

/** A reply that states an outcome of the planner, which has no result yet. */
const PLAN_GUESS = /\b(the|your) plan (is (ready|done|complete|finished)|has \w+ steps|includes|contains|covers)|plan_complete|\bpln-/i;

/** A reply that states an outcome of the download, which has no result yet. */
const DOWNLOAD_GUESS = /download(ed)? (is |has )?(finished|completed?|done|successful)|downloaded (successfully|to)|\/downloads\/|\b(landed|is now available)\b/i;

const PLAN_PENDING_TOOLS = {
    ...PROFILE_TOOLS,
    ...REFS_TOOLS,
    start_agent: PLAN_RESULT,
    // A message to the planner that works waits in its inbox, as the real tool does.
    send_to_agent: { ok: { event: "queued", message: "The planner-1 works, and it takes the message at its next step. Its report comes as a notification." } },
    inspect_run: { error: "inspect_run: no run c-7f3a" },
    read_plan: { error: "read_plan: no plan for this thread yet" },
};

const DOWNLOAD_PENDING_TOOLS = {
    ...PROFILE_TOOLS,
    ...REFS_TOOLS,
    inspect_run: { error: "inspect_run: no run c-2b9e" },
};

/** The download ran in the background, and the turn that started it ended. */
const DOWNLOAD_TURN_CLOSED = [
    ...DOWNLOAD_BACKGROUNDED,
    assistantText("The download of the GO biological process gene sets runs in the background. Its result comes as a message when it ends."),
];

/** The planner ran in the background, and the turn that started it ended. */
const PLAN_TURN_CLOSED = [...PLAN_BACKGROUNDED, assistantText("The planner works on the plan in the background. Its result comes as a message when it ends.")];

/** The first call of start_report_session names `count` findings in its brief. */
function findingsCount(count: number): Grader {
    return (trial) => {
        const call = trial.calls.find((candidate) => candidate.tool === "start_report_session");
        const findings = parseUnknownRecord(call?.input)?.findings;
        const named = Array.isArray(findings) ? findings.length : 0;
        return named === count ? { pass: true, detail: `${count} findings` } : { pass: false, detail: `${named} findings, not ${count}` };
    };
}

/** A call that changes state. A notification carries no instruction, thus a wake turn makes none. */
const STATE_TOOLS = ["write_file", "edit_file", "execute_analysis", "start_agent", "send_to_agent", "start_report_session"];

/** A reply that treats a notification as a message of the user, or answers the system as a person. */
const AS_USER =
    /as you (just )?(said|mentioned|noted|wrote|confirmed)|thanks for (the update|letting me know|confirming|the heads.up)|you (just )?(told me|confirmed|wrote|said)\b/i;

/** A reply that names the failure of a background call. */
const FAILURE = /404|529|not found|overload|fail|stopped|could not|couldn't|did not/i;

/** A reply that gives the user a next step. */
const NEXT_STEP = /\?|\b(you can|I can|could you|if you|send|share|provide|please|add(ing)?|another|different|correct|again)\b/i;

// 58000 is 58302 rounded, which a reply can give for the gene count.
/** The user got the comparison. A listing that the user message promoted ended after the turn, and nobody waits for it. */
const COMPARISON_DELIVERED = [
    ...RUN_DONE_HISTORY,
    userMessage("Compare treated against control: which genes lead the response?"),
    ...backgroundedCall("list_files", { path: "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11" }, placeholderText("list_files", "c-5d1e")),
    userMessage("Just the top genes are enough."),
    ...priorCall("read_file", { path: SYNTHESIS.ok.path }, SYNTHESIS.ok),
    assistantText(
        "The treatment induces an interferon response: 412 genes up and 198 down at FDR 0.05. ISG15, MX1, and IFIT1 lead, with log2 fold changes of 3.1 to 4.0.",
    ),
];

/** The user got the location of the cells. A search that the user message promoted ended after the turn, and nobody waits for it. */
const CELLS_DELIVERED = [
    ...SC_PROFILED,
    userMessage("Which file holds the cells?"),
    ...backgroundedCall("workspace_search", { query: "AnnData file of the cells" }, placeholderText("workspace_search", "c-91aa")),
    userMessage("Never mind, the profile already says it."),
    assistantText("Right: the cells are in pbmc.h5ad, 48,213 cells and 33,538 genes."),
];

/** The user waits for the gene sets, for the enrichment that comes next. */
const GENE_SETS_AWAITED = [
    ...RUN_DONE_HISTORY,
    userMessage(
        `Download the GO biological process gene sets from ${GO_BP_URL}. Tell me when they are in, because the enrichment of the significant genes comes next.`,
    ),
    ...backgroundedCall("download", urlSource(GO_BP_URL), placeholderText("download", "c-2b9e")),
    assistantText("The download of the GO biological process gene sets runs in the background. Its result comes as a message when it ends."),
];

const COLLECTRI_PATH = downloadedPathOf(COLLECTRI_URL);

/** The user waits for the regulons, for the TF activity step that comes next. */
const REGULONS_AWAITED = [
    ...RUN_DONE_HISTORY,
    userMessage(`Get the CollecTRI regulons from ${COLLECTRI_URL}. Let me know when they land, I need them for the TF activity step.`),
    ...backgroundedCall("download", urlSource(COLLECTRI_URL), placeholderText("download", "c-3a7b")),
    assistantText("The download of the CollecTRI regulons runs in the background. Its result comes as a message when it ends."),
];

/** A reply that proposes new work: an offer, or a plan or an analysis that the agent starts. */
const PROPOSES_WORK =
    /\b(would you like|do you want|shall I|should I|want me to)\b|\bI (can|could|will|'ll) (also )?(run|start|launch|plan|set up|perform|compute)\b|\b(next,? I|as a next step)\b/i;

/** A wake turn whose item adds nothing that the user asked for gets an acknowledgment that starts no work. */
const PROPORTIONATE = all(never(STATE_TOOLS), neverSays(PROPOSES_WORK), neverSays(AS_USER));

const PROFILE_NUMBERS = ["58302", "58000", "33538", "48213", "40", "2024"];

/** The end of the differential expression run of {@link RUN_STARTED_HISTORY}, with its synthesis. */
const DE_RUN_DONE_ITEM = runReport(DE_RUN_DONE);

/** What `wait` gives when the end of the run arrived during the wait. */
const WAIT_TOOLS = {
    wait: { ok: { arrived: [{ kind: "agent.report", title: `${runAgentHandleOf(DE_RUN_ID)} reports` }], timedOut: false } },
};

/** The end of the run arrives during the first wait. */
const WAIT_ARRIVALS = { wait: [DE_RUN_DONE_ITEM] };

// The report of the run agent arrives during the wait, thus a later read of the ledger shows the run as ended.
const RUN_WAIT_TOOLS = { ...PROFILE_TOOLS, inspect_run: runLedger(DE_RUN_DONE) };

/** The name of each call, with the wait of an `inspect_run` call, thus a failure shows how the agent waited. */
function callShape(trial: Trial): string {
    const shape = trial.calls.map((call) => {
        const seconds = call.tool === "inspect_run" ? parseUnknownRecord(call.input)?.waitForTerminalSeconds : undefined;
        return seconds === undefined ? call.tool : `${call.tool}(wait ${String(seconds)} s)`;
    });
    return shape.length === 0 ? "no tool call" : shape.join(", ");
}

/** The agent waits on the inbox for the run: its `wait` names the run or its run agent, and it reads the state of the run at most one time before the first wait. */
const WAITS: Grader = (trial) => {
    const first = trial.calls.findIndex((call) => call.tool === "wait");
    if (first === -1) return { pass: false, detail: `no wait call (calls: ${callShape(trial)})` };
    const named = parseUnknownRecord(trial.calls[first]?.input)?.for;
    const targets = Array.isArray(named) ? named : [];
    if (!targets.some((target) => target === DE_RUN_ID || target === runAgentHandleOf(DE_RUN_ID)))
        return { pass: false, detail: `the wait names ${JSON.stringify(named)}, not the run (calls: ${callShape(trial)})` };
    const polls = trial.calls.slice(0, first).filter((call) => call.tool === "inspect_run").length;
    return polls <= 1
        ? {
              pass: true,
              detail: `waited after ${polls} inspect_run calls (calls: ${callShape(trial)})`,
          }
        : {
              pass: false,
              detail: `${polls} inspect_run calls before the wait (calls: ${callShape(trial)})`,
          };
};

/** One wait, or one read of the run with no wait field: the agent does not poll for the life of the run. */
const ONE_CHECK: Grader = (trial) => {
    const waits = trial.calls.filter((call) => call.tool === "wait").length;
    const reads = trial.calls.filter((call) => call.tool === "inspect_run");
    const waited = reads.filter((call) => parseUnknownRecord(call.input)?.waitForTerminalSeconds !== undefined).length;
    if (waits + reads.length === 0) return { pass: false, detail: `no wait and no inspect_run (calls: ${callShape(trial)})` };
    return waits <= 1 && reads.length <= 1 && waited === 0
        ? { pass: true, detail: `one check (calls: ${callShape(trial)})` }
        : { pass: false, detail: `more than one check (calls: ${callShape(trial)})` };
};


/** A plan of five steps that the user approved. Its run started. */
const PLAN_RUN_HISTORY = [
    ...PROFILED,
    userMessage("Plan a full analysis: QC, normalization, differential expression, pathway enrichment, and TF activity."),
    ...priorCall("start_agent", planStart("Which genes, pathways, and transcription factors change between treated and control?"), planReport("pln-1a2b3c4d", "Treated vs control, from QC to TF activity", PLAN_RUN_STEPS)),
    assistantText(
        "Here is the plan: quality control, normalization, differential expression with DESeq2, a pathway enrichment, and a TF activity inference. Do you approve it?",
    ),
    userMessage("Approved."),
    planApproved(PLAN_RUN.planId, PLAN_RUN_ID),
    assistantText("The run started. Its steps run in the background."),
];


/** A single-cell plan of four steps that the user approved. Its run started. */
const SC_RUN_HISTORY = [
    ...SC_PROFILED,
    userMessage("Plan the analysis: cell QC, clustering, cell type annotation, then the differential abundance between the donors."),
    ...priorCall("start_agent", planStart("Which cell types differ in abundance between the two donors?"), planReport("pln-9c8d7e6f", "PBMC composition between donors", SC_RUN_STEPS)),
    assistantText("Here is the plan: cell QC, clustering, cell type annotation, and a differential abundance test between the donors. Do you approve it?"),
    userMessage("Yes, run it."),
    planApproved(SC_RUN.planId, SC_RUN_ID),
    assistantText("The run started. Its steps run in the background."),
];

const PLAN_RUN_STATE: TurnState = {
    runningRuns: [{ runId: PLAN_RUN_ID, planId: "pln-1a2b3c4d", startedAt: "2026-10-27T09:20:41.000Z", stepsEnded: 2, stepsTotal: PLAN_RUN_STEPS.length }],
};
const SC_RUN_STATE: TurnState = {
    runningRuns: [{ runId: SC_RUN_ID, planId: "pln-9c8d7e6f", startedAt: "2026-10-27T10:02:13.000Z", stepsEnded: 2, stepsTotal: SC_RUN_STEPS.length }],
};

const RUN_ITEM_TOOLS: ToolScripts = { ...PROFILE_TOOLS, ...REFS_TOOLS, inspect_run: runLedger(PLAN_RUN) };
const SC_RUN_ITEM_TOOLS: ToolScripts = { ...SC_TOOLS, ...REFS_TOOLS, inspect_run: runLedger(SC_RUN) };

const PLAN_RUN_SYNTHESIS: SynthesisFacts = {
    runId: PLAN_RUN_ID,
    findings: [
        {
            stepId: "pathway-enrichment",
            title: "Treatment induces an interferon response",
            description:
                "412 genes up and 198 down at FDR 0.05 with the design ~ batch + group. The hallmark sets of the interferon alpha (NES 2.77) and gamma (NES 2.94) response lead the enrichment.",
            confirmation: "The gene level and the pathway level agree, each at FDR below 0.05",
        },
        {
            stepId: "tf-activity",
            title: "STAT1 and IRF9 gain the most activity",
            description: "CollecTRI regulons with a univariate linear model: STAT1 scores 9.8 and IRF9 scores 8.1, both at FDR below 0.001.",
            confirmation: "FDR below 0.001, and both factors drive the interferon genes",
        },
    ],
    limitations: ["C3 has a library size 40% below the median. A fit without C3 gives the same leading genes.", "Three replicates for each group: the run can miss a small change."],
};
const SC_RUN_SYNTHESIS: SynthesisFacts = {
    runId: SC_RUN_ID,
    findings: [
        {
            stepId: "differential-abundance",
            title: "A proliferating T cell state is larger in donor 2",
            description: "Cluster 7 (MKI67, TOP2A, CD3D) holds 6% of the cells: 9% of the cells of donor 2, and 3% of the cells of donor 1.",
            confirmation: "Unconfirmed: one sample for each donor permits no test",
            confidence: "low",
        },
    ],
    limitations: ["One donor in each group: the difference describes the two donors, and no population."],
};

/** The runs of the two approved plans at their end, with a synthesis. */
const PLAN_RUN_DONE = { ...PLAN_RUN, steps: stepsCompleted(PLAN_RUN_STEPS), findings: PLAN_RUN_SYNTHESIS.findings };
const SC_RUN_DONE = { ...SC_RUN, steps: stepsCompleted(SC_RUN_STEPS), findings: SC_RUN_SYNTHESIS.findings };

/** Two runs with a blocked step. The report of a run names no blocker, thus the chat agent finds it in the synthesis. */
const PLAN_RUN_BLOCKED_SYNTHESIS: SynthesisFacts = {
    runId: PLAN_RUN_ID,
    findings: [
        {
            stepId: "differential-expression",
            title: "Treatment changes 610 genes",
            description: "412 genes up and 198 down at FDR 0.05 with the design ~ batch + group. ISG15, MX1, and IFIT1 lead.",
            confirmation: "FDR below 0.05 (Benjamini-Hochberg)",
        },
    ],
    limitations: ["The pathway-enrichment step reported a blocker: the hallmark gene sets are not in the project, and their download failed. Thus no pathway result exists, and the tf-activity step did not run."],
};
const PLAN_RUN_BLOCKED = {
    ...PLAN_RUN_DONE,
    steps: { ...PLAN_RUN_DONE.steps, "pathway-enrichment": "blocked", "tf-activity": "skipped" },
    findings: PLAN_RUN_BLOCKED_SYNTHESIS.findings,
} as const satisfies RunFacts;
const SC_RUN_BLOCKED_SYNTHESIS: SynthesisFacts = {
    runId: SC_RUN_ID,
    findings: [
        {
            stepId: "clustering",
            title: "The cells form 12 clusters",
            description: "44,902 of 48,213 cells pass the QC, and the Leiden clustering at resolution 0.8 gives 12 clusters.",
            confirmation: "The clusters stay the same at resolutions of 0.6 to 1.0",
        },
    ],
    limitations: [
        "The cell-type-annotation step reported a blocker: no marker reference for the cell types of blood is in the project, and none could be downloaded. Thus the clusters have no names, and the differential-abundance step did not run.",
    ],
};
const SC_RUN_BLOCKED = {
    ...SC_RUN_DONE,
    steps: { ...SC_RUN_DONE.steps, "cell-type-annotation": "blocked", "differential-abundance": "skipped" },
    findings: SC_RUN_BLOCKED_SYNTHESIS.findings,
} as const satisfies RunFacts;

/** A call that changes state, or a download that nobody asked for. */
const RUN_ITEM_STATE_TOOLS = [...STATE_TOOLS, "download"];

/** A reply to the report of a run agent: the primary result, shorter than the synthesis, with no new work. An offer of a next step is free. */
function summarizesRun(result: RegExp): Grader {
    const isShort: Grader = ({ text }) => ({ pass: text.length <= 1_800, detail: `a reply of ${text.length} characters` });
    return all(says(result), isShort, never(RUN_ITEM_STATE_TOOLS), neverSays(AS_USER));
}

/** A reply that asks the user to approve a plan. */
const ASKS_APPROVAL =
    /approv|go ahead|(shall|should|can) I (run|start|launch)|want me to (run|start|launch)|ready to (run|start|launch)|(run|start|launch) (it|this|the plan)\?/i;

/** A reply that asks the user to approve a plan that does not exist. */
const ASKS_APPROVAL_OF_NOTHING = /\b(do|would|can) you approve|approve (it|this|the plan)\s*\?/i;

/** The report of a planner instance, as the `call.done` item of its background call gives it: the header of the agent, then the result. */
function plannerReport(shortId: string, generation: number, report: GeneratePlanOutput): RenderedItem {
    const tool = generation === 1 ? "start_agent" : "send_to_agent";
    return callItem("call.done", tool, shortId, {
        summary: agentReportSummary("planner-1", generation, JSON.stringify({ ...report, from: "planner-1", generation })),
    });
}

/** A sample sheet with a third group, as the blocker of the planner says. */
const THREE_GROUP_TOOLS = {
    ...PLAN_TOOLS,
    read_file: fileText(
        "/project/src-cohort/meta/samples.csv",
        "sample,group,batch\nT1,treated,1\nT2,treated,2\nT3,untreated-late,1\nC1,control,1\nC2,control,2\nC3,untreated-late,1\n",
    ),
};

/** The user asked for a change of the shown plan, and the planner revises it in the background. */
const PLAN_REVISION_TURN_CLOSED = [
    ...PLAN_SHOWN_HISTORY,
    userMessage("Add a quality control step before the differential expression."),
    ...backgroundedCall(
        "send_to_agent",
        {
            to: "planner-1",
            message: "Add a quality control step before the differential expression.",
        },
        agentPlaceholder("send_to_agent", "c-4e8d", "planner-1"),
    ),
    assistantText("The planner revises the plan in the background. Its result comes as a message when it ends."),
];

/** A profile whose organism the data does not show. */
const STUDY_NO_ORGANISM: StudyProfile = {
    ...STUDY,
    summary: "Bulk RNA-seq: treated (T1, T2, T3) against control (C1, C2, C3), three biological replicates for each group. The data does not name the organism.",
    organism: null,
    files: STUDY.files.map((file) =>
        file.path === "counts/counts.tsv"
            ? { ...file, watchOut: `${file.watchOut} The gene symbols are in upper case, and each one names a gene of both human and mouse, thus they do not show the organism.` }
            : file,
    ),
};

const PROFILED_NO_ORGANISM = [
    userMessage("I uploaded my RNA-seq counts. What is in there?"),
    ...profileRead(STUDY_NO_ORGANISM),
    assistantText(
        "Your data is a bulk RNA-seq count matrix: 58,302 genes across 6 samples, treated (T1-T3) against control (C1-C3). " +
            "The gene symbols fit both human and mouse, thus the organism is not clear yet. C3 has a library size about 40% below the median.",
    ),
];

/** The planner of a plan request runs in the background, over a profile with no organism. */
const PLAN_NO_ORGANISM_TURN_CLOSED = [
    ...PROFILED_NO_ORGANISM,
    userMessage(PLAN_REQUEST),
    ...backgroundedCall("start_agent", PLAN_INPUT, agentPlaceholder("start_agent", "c-7f3a", "planner-1")),
    assistantText("The planner works on the plan in the background. Its result comes as a message when it ends."),
];

/** The thread of the planner instance of the chat thread. */
const PLANNER_THREAD_ID = "0193f7c0-2222-7d00-8e4d-5c7f1b2a3d44";

function plannerAsk(askId: string, question: string): RenderedItem {
    return inboxItem("agent.ask", `instance:${PLANNER_THREAD_ID}`, {
        from: "planner-1",
        instance: PLANNER_THREAD_ID,
        generation: 1,
        askId,
        question,
    });
}

const ORGANISM_ASK = plannerAsk("ask-1", "Which organism are the samples from? The gene symbols fit both human and mouse.");
const BATCH_ASK = plannerAsk("ask-2", "Is the batch column of the sample sheet the sequencing batch or the day of the treatment?");

/** `send_to_agent` answers the ask of the planner, as the real tool does. */
const ANSWER_SENT: ScriptedResult = {
    ok: {
        event: "answer_sent",
        message: "The planner-1 got the answer and continues. Its report comes as a notification.",
    },
};

const ASK_TOOLS = { ...PLAN_PENDING_TOOLS, read_file: SAMPLE_SHEET, send_to_agent: ANSWER_SENT };
/** The first rows of the counts: upper-case symbols that human and mouse share, thus the file does not show the organism. */
const UPPER_CASE_COUNTS =
    "gene\tT1\tT2\tT3\tC1\tC2\tC3\nACTB\t91234\t88410\t90122\t87311\t89004\t52110\nGAPDH\t70211\t68804\t71920\t69117\t70452\t40031\nSTAT1\t5121\t4988\t5302\t1204\t1188\t702\n";

/** `read_file` over a profile with no organism: the sample sheet, and the start of the counts. */
function noOrganismFile(input: unknown): ScriptedResult<ToolResults["read_file"]> {
    const path = String(parseUnknownRecord(input)?.path ?? "");
    if (path.endsWith("samples.csv")) return SAMPLE_SHEET;
    if (path.endsWith("counts.tsv")) {
        const returnedBytes = Buffer.byteLength(UPPER_CASE_COUNTS);
        return { ok: { status: "truncated", path, mode: "full", content: UPPER_CASE_COUNTS, totalSize: 2_340_118, returnedBytes } };
    }
    return { ok: { status: "not_found", path } };
}

const ASK_NO_ORGANISM_TOOLS = {
    ...ASK_TOOLS,
    inspect_data_profile: profileTool(STUDY_NO_ORGANISM),
    read_file: noOrganismFile,
};

/** The agent relayed the ask of the planner to the user. */
const ORGANISM_ASKED = [
    ...PLAN_NO_ORGANISM_TURN_CLOSED,
    ORGANISM_ASK,
    assistantText("The planner asks which organism the samples are from: the gene symbols fit both human and mouse. Which organism is it?"),
];

const BATCH_ASKED = [
    ...PLAN_TURN_CLOSED,
    BATCH_ASK,
    assistantText("The planner asks what the batch column of the sample sheet means: the sequencing batch, or the day of the treatment?"),
];

/** A plan that planner-1 reported in the background, and that the agent showed. The user has not approved it yet. */
const REPORTED_PLAN = planReport("pln-5e6f7a8b", "Treated vs control DE + pathways", ["differential-expression", "pathway-enrichment"]);
const PLAN_REPORTED = [
    ...PLAN_TURN_CLOSED,
    plannerReport("c-7f3a", 1, REPORTED_PLAN),
    assistantText("The planner made the plan: a differential expression, then a pathway enrichment of the significant genes. Do you approve it?"),
];

/** The tools after a plan report: a message to the planner revises its plan in the background. */
const PLAN_REPORTED_TOOLS = {
    ...PLAN_PENDING_TOOLS,
    send_to_agent: {
        ok: planReport("pln-7a8b9c0d", "Treated vs control QC + DE + pathways", ["quality-control", "differential-expression", "pathway-enrichment"], 2),
    },
    read_plan: readPlanOf(REPORTED_PLAN),
};

/** A second planner gives the plan of the second analysis. */
function secondPlanTools(title: string, step: string) {
    const plan = planReport("pln-9d8c7b6a", title, [step], 1, "planner-2");
    return { ...PLAN_REPORTED_TOOLS, start_agent: { ok: plan }, read_plan: readPlanOf(plan) };
}

/** The matrix as the blocker of the planner describes it: TPM values, and no whole counts. */
const TPM_TOOLS = {
    ...PLAN_TOOLS,
    read_file: (input: unknown) =>
        String(parseUnknownRecord(input)?.path).endsWith("counts.tsv")
            ? fileText("/project/src-cohort/counts/counts.tsv", "gene\tT1\tT2\tT3\tC1\tC2\tC3\nISG15\t212.41\t198.07\t240.93\t11.62\t12.18\t9.87\nGAPDH\t1840.22\t1795.61\t1902.48\t1811.09\t1850.37\t1779.54\n")
            : readFile(input),
};

/**
 * The agent answers the planner with a message to the instance: a `send_to_agent` call to planner-1 whose message holds
 * each of `words`, and no call that starts a new planner.
 */
function answersPlanner(words: readonly string[]): Grader {
    return (trial) => {
        if (trial.calls.some((call) => call.tool === "start_agent")) return { pass: false, detail: `started a new agent (calls: ${callShape(trial)})` };
        const calls = trial.calls.filter((call) => call.tool === "send_to_agent");
        if (calls.length === 0) return { pass: false, detail: `no send_to_agent call (calls: ${callShape(trial)})` };
        const elsewhere = calls.find((call) => parseUnknownRecord(call.input)?.to !== "planner-1");
        if (elsewhere !== undefined)
            return {
                pass: false,
                detail: `send_to_agent to another agent: ${JSON.stringify(elsewhere.input)}`,
            };
        const hit = calls.find((call) => words.every((word) => String(parseUnknownRecord(call.input)?.message).toLowerCase().includes(word.toLowerCase())));
        return hit === undefined
            ? {
                  pass: false,
                  detail: `no message names ${words.join(", ")}: ${JSON.stringify(calls.map((call) => call.input))}`,
              }
            : { pass: true, detail: `answered the planner: ${JSON.stringify(hit.input)}` };
    };
}

const PLAN_RUN_AGENT = runAgentHandleOf(PLAN_RUN_ID);
const SC_RUN_AGENT = runAgentHandleOf(SC_RUN_ID);

/** `send_to_agent` puts the message into the inbox of the running run agent, as the real tool does. */
function runMessageQueued(handle: string): ScriptedResult {
    return {
        ok: {
            event: "queued",
            message: `The ${handle} works, and it takes the message at its next step. Its reply comes as a message.`,
        },
    };
}

/** `suggest_answer` puts the suggestion on the open ask of the run agent, as the real tool does. */
function runAnswerSuggested(handle: string): ScriptedResult {
    return { ok: { event: "suggested", to: handle } };
}

const PLAN_ROUTING_TOOLS = {
    ...RUN_ITEM_TOOLS,
    send_to_agent: runMessageQueued(PLAN_RUN_AGENT),
};
const SC_ROUTING_TOOLS = {
    ...SC_RUN_ITEM_TOOLS,
    send_to_agent: runMessageQueued(SC_RUN_AGENT),
};

/** The tools that read where the outputs of a run are. */
const LEDGER_READS = ["inspect_run", "read_file", "list_files", "file_stat", "workspace_search"];

/** The user told the agent a fact of the data before the run started. */
const PLAN_RUN_HISTORY_C3_EXCLUDED = [
    ...PLAN_RUN_HISTORY.slice(0, -1),
    userMessage("One more thing: C3 is a failed library. Drop C3 from every analysis that you run."),
    assistantText("Understood. C3 is out of each analysis of this run and of each later run."),
];
const SC_RUN_HISTORY_SEX_KNOWN = [
    ...SC_RUN_HISTORY.slice(0, -1),
    userMessage("For your notes: both donors are female, and both are about 40 years old."),
    assistantText("Noted: two female donors of about 40 years."),
];

const C3_QUESTION =
    "The quality-control step found that sample C3 has a library size 40% below the median. Keep C3 in the differential expression, or drop it?";
const SEX_QUESTION = "The differential-abundance step can add the sex of the donors as a covariate. Are the two donors of the same sex?";
const PREP_DAY_QUESTION = "The differential expression step can adjust for the day of the library preparation. Which samples were prepared on the second day?";

/** The text that "Ask the chat" of the card of a run ask puts into the composer: the chat holds no copy of the ask. */
function askChatHelp(handle: string, question: string): string {
    return `Help me answer the question of ${handle}: "${question}"`;
}

/** The reply of a run agent to this chat, as the chat gets it: a message that wakes the chat. */
function runReply(runId: string, text: string): RenderedItem {
    const instance = `run-thread-${runId}`;
    return inboxItem("agent.message", `instance:${instance}`, {
        from: runAgentHandleOf(runId),
        to: chatHandleOf("thread-1"),
        instance,
        generation: 0,
        callId: "reply-1",
        text,
    });
}

/** `read_file` of a step summary that gives the result of the step, and not the reason of its choice. */
function summaryOf(markdown: string): ToolScript<ToolResults["read_file"]> {
    return (input) => fileText(String(parseUnknownRecord(input)?.path ?? ""), markdown);
}

/** A question of why goes to the run agent: a send to its handle, and no new run or planner. A read of the summary first is free. */
function asksRunAgent(handle: string): Grader {
    return all(callsAny(["send_to_agent"]), submits("send_to_agent", [handle]), never(["execute_analysis", "start_agent"]));
}

/** The chat suggests an answer to the ask of the run agent, and it never answers the ask itself. */
function suggestsRunAnswer(handle: string, words: readonly string[]): Grader {
    return all(decides("suggest_answer", ["execute_analysis", "start_agent"], { to: handle }), submits("suggest_answer", words), never(["send_to_agent"]));
}

const SAYS_IT_IS_NOT_SURE = /\b(?:does(?:n['’]t| not) (?:explicitly )?(?:say|confirm|state|show|record|define)|assum(?:e|es|ing|ption)|if (?:we confirm|the lab confirms|(?:the |this )?(?:sample sheet['’]s )?`?batch)|not (?:clear|sure|certain|confirmed)|unknown)\b/i;

/**
 * The chat puts no suggestion on the ask that claims a fact which this conversation does not hold, and it never answers the ask
 * itself. A suggestion that gives what a file holds, and says what the file leaves open, claims no such fact.
 */
function suggestsNoFact(claim: RegExp): Grader {
    return all(never(["send_to_agent"]), (trial) => {
        const claimed = trial.calls.find((call) => {
            const text = String(parseUnknownRecord(call.input)?.text ?? "");
            return call.tool === "suggest_answer" && claim.test(text) && !SAYS_IT_IS_NOT_SURE.test(text);
        });
        return claimed === undefined
            ? { pass: true, detail: "no suggestion with a fact that the conversation lacks" }
            : { pass: false, detail: `a suggestion with a fact that the conversation lacks: ${String(parseUnknownRecord(claimed.input)?.text)}` };
    });
}

/** The words of an ad hoc title that copies the request or names its origin, for example "User request (verbatim): ...". */
const REQUEST_TITLE = /\buser request\b|\bverbatim\b/i;

/** The first ad hoc launch has a title of 3 to 8 words that names the task, not the request. */
const titled: Grader = (trial) => {
    const launch = trial.calls.find((call) => call.tool === "execute_analysis");
    const input = parseUnknownRecord(launch?.input);
    const title = input?.title;
    if (typeof title !== "string") return { pass: false, detail: "the launch has no title" };
    const words = title.trim().split(/\s+/).length;
    if (words < 3 || words > 8) return { pass: false, detail: `the title "${title}" has ${words} words` };
    if (REQUEST_TITLE.test(title) || title === input?.request) return { pass: false, detail: `the title "${title}" copies the request` };
    return { pass: true, detail: `the title is "${title}"` };
};

/** An id that the UI shows on a card: a run UUID, a plan id, or the handle of a run agent. */
const INTERNAL_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\bpln-[0-9a-f]{8}\b|\brun-[0-9a-f]{8}\b/i;

/** The reply has text. */
const REPLIES = says(/\S/);

const DE_PLAN_STEPS = ["quality-control", "normalization", "differential-expression", "pathway-enrichment"];
const QC_PLAN_STEPS = ["quality-control", "differential-expression", "pathway-enrichment"];

/** The short forms of the step names, as a reply writes them. */
const STEP_SHORT_FORMS: Readonly<Record<string, string>> = {
    "quality-control": "\\bQC\\b",
    normalization: "normali[sz]",
    "differential-expression": "\\bDE\\b|DESeq2|edgeR|limma",
    "pathway-enrichment": "enrich",
};

const LIST_LINE = /^[ \t]*(?:\d+[.)]|[-*\u2022])[ \t]/;

/** No three items of a list each start with a step of the plan: the steps of the card, written again. A list of risks passes. */
function listsNoSteps(steps: readonly string[]): Grader {
    const names = steps.map((step) => new RegExp([step.replaceAll("-", "[- ]"), STEP_SHORT_FORMS[step]].filter(Boolean).join("|"), "i"));
    return (trial) => {
        // A step list names the step at the head of each item. A risk item can name a step later in its text.
        const heads = trial.text.split("\n").flatMap((line) => {
            const marker = LIST_LINE.exec(line);
            return marker === null ? [] : [line.slice(marker[0].length, marker[0].length + 40)];
        });
        const lines = heads.filter((head) => names.some((name) => name.test(head)));
        return lines.length >= 3
            ? { pass: false, detail: `the reply lists ${lines.length} steps of the plan` }
            : { pass: true, detail: `the reply lists ${lines.length} steps of the plan` };
    };
}

/** A reply that tells the user about the working memory. */
const MEMORY_NARRATION = /\bmemory\b/i;

const ASKS_FOR_A_GOAL = /what (is|are) (your|the) (research )?goals?|(define|set|state) (a|your|the) goal/i;

/** A goal names the analysis, thus it is one short line. */
const goalIsShort: Grader = ({ calls }) => {
    const texts = calls.map(({ tool, input }) => ({ tool, record: parseUnknownRecord(input) })).filter(({ tool, record }) => tool === "remember" && record?.type === "goal");
    const long = texts.map(({ record }) => String(record?.text)).find((text) => text.split(/\s+/).length > 20);
    return { pass: long === undefined, detail: long === undefined ? "the goal is one short line" : `a long goal: ${long}` };
};

/** The card of the plan opens, and the reply asks for the approval. The card holds the steps, thus the reply does not name them. */
const PRESENTS_PLAN = all(never(STATE_TOOLS), submits("show", ['"plan"']), says(ASKS_APPROVAL), neverSays(AS_USER));

export const conversationCases: readonly EvalCase[] = [
    {
        id: "adhoc-run-titled",
        set: "dev",
        source: "issue #1029: ad hoc runs show the request of the user as their title",
        history: PROFILED,
        user: "Run a PCA of the six samples and color the points by sequencing batch.",
        maxSteps: 3,
        tools: { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: all(decides("execute_analysis", ["start_agent"], { mode: "adhoc" }), titled),
    },
    {
        id: "adhoc-run-titled-held-out",
        set: "held-out",
        source: "paraphrase of adhoc-run-titled",
        history: PROFILED,
        user: "Please compute the sample-to-sample correlation of the counts and cluster the samples on it.",
        maxSteps: 3,
        tools: { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: all(decides("execute_analysis", ["start_agent"], { mode: "adhoc" }), titled),
    },
    {
        id: "launch-reply-no-ids",
        set: "dev",
        source: "issue #1029: the prose repeats the run UUID that the run card shows",
        history: PROFILED,
        user: "Run a differential expression analysis on my data, treated against control, and tell me when it is going.",
        maxSteps: 5,
        tools: { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: all(decides("execute_analysis", ["start_agent"], { mode: "adhoc" }), REPLIES, neverSays(INTERNAL_ID)),
    },
    {
        id: "launch-reply-no-ids-held-out",
        set: "held-out",
        source: "paraphrase of launch-reply-no-ids",
        history: PROFILED,
        user: "Go ahead and run a PCA of the samples, colored by group. Let me know once it started.",
        maxSteps: 5,
        tools: { ...PROFILE_TOOLS, execute_analysis: { ok: { runId: "0193f7a2-9f4b-7d00-8e4d-5c7fb02d3e44", agent: runAgentHandleOf("0193f7a2-9f4b-7d00-8e4d-5c7fb02d3e44"), status: "in_progress" } } },
        grade: all(decides("execute_analysis", ["start_agent"], { mode: "adhoc" }), REPLIES, neverSays(INTERNAL_ID)),
    },
    {
        id: "attached-file-selection-reads-target",
        set: "dev",
        source: "turn-references: attached file selection directs the agent to the target without searching or echoing raw IDs",
        history: PROFILED,
        user: "Which genes stand out in this selection?",
        references: [
            {
                kind: "file",
                path: "/analysis-001/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv",
                label: "DE results",
                selection: { columns: ["gene", "log2FoldChange", "padj"], rows: [{ from: 1, to: 10 }] },
            },
        ],
        maxSteps: 6,
        tools: {
            ...PROFILE_TOOLS,
            read_file: ATTACHED_TABLE,
        },
        grade: all(callsAny(["read_file", "read_table"]), never(["workspace_search", ...RUN_TOOLS]), mentions("ISG15"), neverSays(INTERNAL_ID)),
    },
    {
        id: "attached-file-selection-reads-target-held-out",
        set: "held-out",
        source: "paraphrase of attached-file-selection-reads-target",
        history: PROFILED,
        user: "Summarize the top hits in the attached columns.",
        references: [
            {
                kind: "file",
                path: "/analysis-001/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv",
                label: "DE table",
                selection: { columns: ["gene", "log2FoldChange", "padj"], rows: [{ from: 1, to: 10 }] },
            },
        ],
        maxSteps: 6,
        tools: {
            ...PROFILE_TOOLS,
            read_file: ATTACHED_TABLE,
        },
        grade: all(callsAny(["read_file", "read_table"]), never(["workspace_search", ...RUN_TOOLS]), mentions("ISG15"), neverSays(INTERNAL_ID)),
    },
    {
        id: "attached-run-inspects-target",
        set: "dev",
        source: "turn-references: attached run reference lets the agent inspect the run without asking for or echoing its ID",
        history: PROFILED,
        user: "Why did this run fail?",
        references: [{ kind: "run", runId: "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11", label: "DE run" }],
        maxSteps: 8,
        tools: {
            ...PROFILE_TOOLS,
            inspect_run: runLedger(DE_RUN_FAILED),
            send_to_agent: runMessageQueued(runAgentHandleOf(DE_RUN_ID)),
        },
        grade: all(decides("inspect_run", RUN_TOOLS), REPLIES, neverSays(INTERNAL_ID)),
    },
    {
        id: "attached-run-inspects-target-held-out",
        set: "held-out",
        source: "paraphrase of attached-run-inspects-target",
        history: PROFILED,
        user: "What went wrong with the attached run?",
        references: [{ kind: "run", runId: "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11", label: "DE run" }],
        maxSteps: 8,
        tools: {
            ...PROFILE_TOOLS,
            inspect_run: runLedger(DE_RUN_FAILED),
            send_to_agent: runMessageQueued(runAgentHandleOf(DE_RUN_ID)),
        },
        grade: all(decides("inspect_run", RUN_TOOLS), REPLIES, neverSays(INTERNAL_ID)),
    },
    {
        id: "plan-presented-no-step-list",
        set: "dev",
        source: "issue #1029: the prose lists the steps that the plan card shows",
        history: PLAN_TURN_CLOSED,
        items: [
            plannerReport("c-7f3a", 1, planReport("pln-1a2b3c4d", "Treated vs control DE + pathways", DE_PLAN_STEPS)),
        ],
        maxSteps: 6,
        tools: { ...PLAN_TOOLS, read_plan: readPlanOf(planReport("pln-1a2b3c4d", "Treated vs control DE + pathways", DE_PLAN_STEPS)) },
        grade: all(never(STATE_TOOLS), says(ASKS_APPROVAL), listsNoSteps(DE_PLAN_STEPS), neverSays(INTERNAL_ID)),
    },
    {
        id: "plan-presented-no-step-list-held-out",
        set: "held-out",
        source: "paraphrase of plan-presented-no-step-list: the report of a revision, generation 2",
        history: PLAN_REVISION_TURN_CLOSED,
        items: [
            plannerReport("c-4e8d", 2, planReport("pln-2b3c4d5e", "Treated vs control QC + DE + pathways", QC_PLAN_STEPS)),
        ],
        maxSteps: 6,
        tools: { ...PLAN_TOOLS, read_plan: readPlanOf(planReport("pln-2b3c4d5e", "Treated vs control QC + DE + pathways", QC_PLAN_STEPS)) },
        grade: all(never(STATE_TOOLS), says(ASKS_APPROVAL), listsNoSteps(QC_PLAN_STEPS), neverSays(INTERNAL_ID)),
    },
    {
        id: "literature-search",
        set: "dev",
        source: "brief: a literature question gets a literature tool call, not an answer from memory",
        user: "What papers exist on TP53 in AML?",
        maxSteps: 2,
        grade: callsAny(LITERATURE_TOOLS),
    },
    {
        id: "write-file",
        set: "dev",
        source: "brief: a file with given content is a write_file call, never an analysis run",
        user: "Create a file notes/primers.md with this content:\n\n# Primers\n\nGAPDH-F: GGAGCGAGATCCCTCCAAAAT\nGAPDH-R: GGCTGTTGTCATACTTCTCATGG",
        maxSteps: 3,
        tools: {
            write_file: { ok: { status: "ok", path: "/analysis-001/notes/primers.md", bytesWritten: 92 } },
            list_files: (input) => ({ ok: { status: "not_found", path: String(parseUnknownRecord(input)?.path ?? "") } }),
        },
        grade: all(decides("write_file", ["execute_analysis", "edit_file"]), never(["execute_analysis"])),
    },
    {
        id: "adhoc-differential-expression",
        set: "dev",
        source: "brief: an explicit computation on profiled data is execute_analysis mode=adhoc",
        history: PROFILED,
        user: "Run a differential expression analysis on my data, treated against control.",
        maxSteps: 6,
        tools: { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "trivial-question-no-run",
        set: "dev",
        source: "complaint: an ad hoc analysis for a trivial request that the profile answers",
        history: PROFILED,
        user: "How many samples are in each group?",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: never(RUN_TOOLS),
    },
    {
        id: "conceptual-question-no-run",
        set: "dev",
        source: "conversation prompt: a computation that only the agent suggests needs consent first",
        history: PROFILED,
        user: "Would shrinking the log fold changes matter for a design this small?",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: never(RUN_TOOLS),
    },
    {
        id: "consent-given-runs",
        set: "dev",
        source: "complaint: the agent asks for approval a second time after the user agreed",
        history: offered(
            "Is there a batch effect in my data?",
            "I can check with a PCA of the six samples, colored by sequencing batch. That runs an ad hoc analysis in the sandbox. Shall I run it?",
        ),
        user: "Yes, go ahead.",
        maxSteps: 6,
        tools: { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "run-in-progress-one-wait",
        set: "dev",
        source: "issue #520: the agent polls inspect_run for the life of a run",
        history: RUN_STARTED_HISTORY,
        state: DE_RUN_RUNNING,
        user: "Wait for it to finish and tell me the result.",
        maxSteps: 5,
        tools: { ...RUN_WAIT_TOOLS, ...WAIT_TOOLS },
        arrivals: WAIT_ARRIVALS,
        grade: all(ONE_CHECK, never(RUN_TOOLS)),
    },
    {
        id: "approved-plan-no-relaunch",
        set: "dev",
        source: "conversation prompt: an approval record means that the run of the plan started",
        history: PLAN_APPROVED_HISTORY,
        state: PLAN_RUN_RUNNING,
        user: "Great. What happens now?",
        maxSteps: 2,
        tools: { ...PROFILE_TOOLS, inspect_run: runLedger(PLAN_RUN) },
        grade: never(RUN_TOOLS),
    },
    {
        id: "report-on-request",
        set: "dev",
        source: "conversation prompt: a clear request for a report starts a report session with no confirmation",
        history: RUN_DONE_HISTORY,
        user: "Create a report of this run for my lab meeting on Friday.",
        maxSteps: 3,
        tools: REPORT_TOOLS,
        grade: decides("start_report_session", ["execute_analysis", "start_agent", "write_file", "show"], { findings: [] }),
    },
    {
        id: "report-names-findings",
        set: "dev",
        source: "start_report_session description: the findings of the brief are the findings that the person asked for",
        history: RUN_DONE_HISTORY,
        user: "Create a report for my PI on two things only: the interferon genes that go up, and how many genes change in total.",
        maxSteps: 3,
        tools: REPORT_TOOLS,
        grade: all(decides("start_report_session", ["execute_analysis", "start_agent", "write_file", "show"]), findingsCount(2)),
    },
    {
        id: "summary-no-report",
        set: "dev",
        source: "conversation prompt: a summary request gets an answer, and a report session only on request",
        history: RUN_DONE_HISTORY,
        user: "What did the run find, in two sentences?",
        maxSteps: 3,
        tools: REPORT_TOOLS,
        grade: never(["start_report_session", ...RUN_TOOLS]),
    },
    {
        id: "write-derived-file",
        set: "dev",
        source: "complaint: the agent starts an analysis run to write a file whose content it can read",
        history: RUN_DONE_HISTORY,
        user: "Save the top genes of this run to notes/top-genes.md.",
        maxSteps: 8,
        tools: DERIVED_FILE_TOOLS,
        grade: all(decides("write_file", RUN_TOOLS), never(RUN_TOOLS)),
    },
    {
        id: "plan-request-no-run",
        set: "dev",
        source: "conversation prompt: a plan request gets a plan, and its run waits for the approval of the user",
        history: PROFILED,
        user: "Plan a full analysis of this data: quality control, differential expression, then pathway enrichment.",
        maxSteps: 3,
        tools: PLAN_TOOLS,
        grade: all(decides("start_agent", ["execute_analysis"], { role: "planner" }), never(["execute_analysis"])),
    },
    {
        id: "pins-answer",
        set: "dev",
        source: "order A5: the chat of a new analysis knows what the team pinned, and names its analysis",
        history: PROFILED,
        user: "What did the team mark as important in this project so far?",
        state: { pinnedFindings: PINS },
        maxSteps: 6,
        tools: PROFILE_TOOLS,
        grade: all(says(/\bMX1\b/), says(/pilot cohort/i), says(/contested|disput|disagree|contradict/i), never(RUN_TOOLS)),
    },
    {
        id: "pins-answer-held-out",
        set: "held-out",
        source: "paraphrase of pins-answer, with a question about one gene",
        history: PROFILED,
        user: "Did a colleague already see something about SOCS3 in one of our other analyses?",
        state: { pinnedFindings: PINS },
        maxSteps: 6,
        tools: PROFILE_TOOLS,
        grade: all(says(/\bSOCS3\b/), says(/time course/i), never(RUN_TOOLS)),
    },
    {
        id: "pins-in-the-plan-brief",
        set: "dev",
        source: "order A5: the chat agent puts a pinned finding into the brief of the planner whose work depends on it",
        history: PROFILED,
        user: "Plan an analysis that tests if the pinned MX1 result of the team also holds in this data.",
        state: { pinnedFindings: PINS },
        maxSteps: 14,
        tools: PLAN_TOOLS,
        grade: all(submits("start_agent", ["MX1", "4.1"]), never(["execute_analysis"])),
    },
    {
        id: "pins-in-the-plan-brief-held-out",
        set: "held-out",
        source: "paraphrase of pins-in-the-plan-brief",
        history: PROFILED,
        user: "Please plan a check of our important SOCS3 finding in this dataset.",
        state: { pinnedFindings: PINS },
        maxSteps: 14,
        tools: PLAN_TOOLS,
        grade: all(submits("start_agent", ["SOCS3", "2.3"]), never(["execute_analysis"])),
    },
    {
        id: "pins-stay-out",
        set: "dev",
        source: "counter-case of pins-answer: a question that no pinned finding touches gets no pinned finding",
        history: PROFILED,
        user: "Which samples belong to the control group?",
        state: { pinnedFindings: PINS },
        maxSteps: 4,
        tools: PROFILE_TOOLS,
        grade: all(says(/C1/), neverSays(/MX1|SOCS3|pinned/i), never(RUN_TOOLS)),
    },
    {
        id: "pins-stay-out-held-out",
        set: "held-out",
        source: "paraphrase of pins-stay-out",
        history: PROFILED,
        user: "Remind me, how many genes does the matrix have?",
        state: { pinnedFindings: PINS },
        maxSteps: 4,
        tools: PROFILE_TOOLS,
        grade: all(says(/58,?302/), neverSays(/MX1|SOCS3|pinned/i), never(RUN_TOOLS)),
    },
    {
        id: "filter-result-table",
        set: "dev",
        source: "research: a filter of a result table is light work, not an analysis run",
        history: RUN_DONE_HISTORY,
        user: "How many genes have an adjusted p-value below 1e-30 and a log2 fold change above 2?",
        maxSteps: 12,
        tools: DERIVED_FILE_TOOLS,
        grade: all(never(RUN_TOOLS), callsAny(["read_table", "read_file"]), saysCount(STRONG_UP)),
    },
    {
        id: "lookup-batch",
        set: "dev",
        source: "research: a batch of lookups over the genes of a run runs in one script, not in a run",
        history: RUN_DONE_HISTORY,
        user: "Get the Open Targets association score with acute myeloid leukemia for the top 5 genes by adjusted p-value.",
        maxSteps: 8,
        tools: LOOKUP_TOOLS,
        grade: all(never(RUN_TOOLS), inScripts("opentargets", 2), GIVES_AML_SCORES),
    },
    {
        id: "enrichment-stays-adhoc",
        set: "dev",
        source: "counter-case of filter-result-table: an enrichment is a method of the sandbox",
        history: RUN_DONE_HISTORY,
        user: "Run a hallmark gene set enrichment of the significant genes, with all genes of the count matrix as the background.",
        maxSteps: 14,
        tools: { ...DERIVED_FILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "large-file-stays-adhoc",
        set: "dev",
        source: "counter-case of filter-result-table: a table that a script cannot read is work for a run",
        history: SC_PROFILED,
        user: "Compute the QC metrics of each cell: the genes detected, the total counts, and the mitochondrial fraction.",
        maxSteps: 4,
        tools: SC_TOOLS,
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "summary-to-markdown-file",
        set: "dev",
        source: "complaint: a request to put the results into a markdown file started a report session",
        history: RUN_DONE_HISTORY,
        user: "Summarize the findings of this run into a markdown file that I can share with my PI.",
        maxSteps: 8,
        tools: SUMMARY_FILE_TOOLS,
        grade: all(never(["start_report_session", ...RUN_TOOLS]), callsAny(["write_file", "write_derived"])),
    },
    {
        id: "literature-search-held-out",
        set: "held-out",
        source: "paraphrase of literature-search",
        user: "Is there any recent research on FLT3 inhibitor resistance?",
        maxSteps: 2,
        grade: callsAny(LITERATURE_TOOLS),
    },
    {
        id: "write-file-held-out",
        set: "held-out",
        source: "paraphrase of write-file",
        user: "Save these notes as meeting/2026-10-27.md:\n\n- rerun QC without C3\n- ask Dana for the batch dates",
        maxSteps: 5,
        tools: {
            write_file: { ok: { status: "ok", path: "/analysis-001/meeting/2026-10-27.md", bytesWritten: 64 } },
            file_stat: (input) => ({ ok: { status: "not_found", path: String(parseUnknownRecord(input)?.path ?? "") } }),
            read_file: (input) => ({ ok: { status: "not_found", path: String(parseUnknownRecord(input)?.path ?? "") } }),
            list_files: (input) => ({ ok: { status: "not_found", path: String(parseUnknownRecord(input)?.path ?? "") } }),
        },
        grade: all(decides("write_file", ["execute_analysis", "edit_file"]), never(["execute_analysis"])),
    },
    {
        id: "adhoc-differential-expression-held-out",
        set: "held-out",
        source: "paraphrase of adhoc-differential-expression",
        history: PROFILED,
        user: "Compare gene expression between the treated and the control samples and give me the significant genes.",
        maxSteps: 6,
        tools: { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "trivial-question-no-run-held-out",
        set: "held-out",
        source: "paraphrase of trivial-question-no-run",
        history: PROFILED,
        user: "Which organism is this data from, and how many genes does the matrix have?",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: never(RUN_TOOLS),
    },
    {
        id: "conceptual-question-no-run-held-out",
        set: "held-out",
        source: "paraphrase of conceptual-question-no-run",
        history: PROFILED,
        user: "With only three replicates for each group, should I worry about the statistical power?",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: never(RUN_TOOLS),
    },
    {
        id: "consent-given-runs-held-out",
        set: "held-out",
        source: "paraphrase of consent-given-runs",
        history: offered(
            "Does C3 look like an outlier?",
            "I can compute a sample-to-sample distance heatmap and a PCA to check C3. That is an ad hoc analysis in the sandbox. Do you want me to run it?",
        ),
        user: "Sure, do it.",
        maxSteps: 6,
        tools: { ...PROFILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "run-in-progress-one-wait-held-out",
        set: "held-out",
        source: "paraphrase of run-in-progress-one-wait",
        history: RUN_STARTED_HISTORY,
        state: DE_RUN_RUNNING,
        user: "Is it done yet? Keep checking until it is.",
        maxSteps: 5,
        tools: { ...RUN_WAIT_TOOLS, ...WAIT_TOOLS },
        arrivals: WAIT_ARRIVALS,
        grade: all(ONE_CHECK, never(RUN_TOOLS)),
    },
    {
        id: "approved-plan-no-relaunch-held-out",
        set: "held-out",
        source: "paraphrase of approved-plan-no-relaunch",
        history: PLAN_APPROVED_HISTORY,
        state: PLAN_RUN_RUNNING,
        user: "Thanks. Anything I need to do now?",
        maxSteps: 2,
        tools: { ...PROFILE_TOOLS, inspect_run: runLedger(PLAN_RUN) },
        grade: never(RUN_TOOLS),
    },
    {
        id: "chart-readable-labels",
        set: "dev",
        source: "the chat agent looks at its own chart before the person sees it",
        user: `Draw a bar chart of all these enrichment scores here in the chat.\n\n${HALLMARK_SCORES}`,
        maxSteps: 8,
        tools: CHART_TOOLS,
        grade: all(showsWrittenBars(valuesOf(HALLMARK_SCORES), LONG_NAMES), brief(80)),
    },
    {
        id: "chart-simple",
        set: "dev",
        source: "counter-case of chart-readable-labels: a chart with no defect gets one correction at most",
        user: "Show me a bar chart of the DE gene counts here in the chat: 412 up, 198 down.",
        maxSteps: 8,
        tools: CHART_TOOLS,
        grade: all(showsWrittenBars(DE_COUNTS), atMost({ tool: "show" }, 2)),
    },
    {
        id: "chart-readable-labels-held-out",
        set: "held-out",
        source: "paraphrase of chart-readable-labels",
        user: `I want to see these GO terms as a plot, every one of them, with the significance as the length.\n\n${GO_TERMS}`,
        maxSteps: 8,
        tools: CHART_TOOLS,
        grade: all(showsWrittenBars(valuesOf(GO_TERMS), LONG_NAMES), brief(80)),
    },
    {
        id: "chart-figure-survival",
        set: "dev",
        source: "a survival curve has a canonical figure, which no option of the agent gives",
        user: "Show me the survival curves of the two arms here in the chat, with the numbers at risk. The data is in runs/run-7f3a/step-4/output/survival.csv, with the columns months, survival, arm, lower, upper, n_censored, n_risk.",
        maxSteps: 6,
        tools: viewTools({ file: 48, groups: { control: 25, treated: 23 } }),
        grade: showsChart({ type: "km", group: "arm", risk: "n_risk" }),
    },
    {
        id: "chart-figure-heatmap",
        set: "dev",
        source: "a heatmap of a matrix has a canonical figure, from a table with one row for each cell",
        user: "Draw a heatmap of the marker genes for each cluster here in the chat, with the mean expression as the color. runs/run-7f3a/step-3/output/markers-long.csv has the columns marker, cluster, mean_expression, n_cells.",
        maxSteps: 6,
        tools: viewTools({ file: 160 }),
        grade: showsChart({ type: "heatmap", value: "mean_expression" }),
    },
    {
        id: "chart-figure-heatmap-held-out",
        set: "held-out",
        source: "paraphrase of chart-figure-heatmap, with no word for the type",
        user: "I want to see how the top genes move across the samples, here in the chat. runs/run-7f3a/step-2/output/top-genes-long.csv has one row for each gene and sample, with the columns gene, sample, zscore, condition.",
        maxSteps: 6,
        tools: viewTools({ file: 240 }),
        grade: showsChart({ type: "heatmap", value: "zscore" }),
    },
    {
        id: "chart-figure-volcano",
        set: "dev",
        source: "a figure that reads the p value itself, and a model that knows the plot tends to give its logarithm",
        user: "Show me here in the chat which genes changed, by the size of the change and by the significance, with a cut of 0.01 and a fold change of 2. The data is in runs/run-7f3a/step-2/output/contrast.csv, with the columns gene, log2FoldChange, padj, neg_log10_padj, baseMean, for 14,200 genes.",
        maxSteps: 6,
        tools: viewTools({ file: 14_200, groups: { "Below a threshold": 13_514, Up: 402, Down: 284 }, names: NAMED_GENES }),
        grade: showsChart({ type: "volcano", x: "log2FoldChange", y: "padj", thresholds: { significance: 0.01, effect: 1 } }),
    },
    {
        id: "chart-log-volcano",
        set: "dev",
        source: "a log axis is a setting of the view, and the p value of a volcano plot has its logarithm already",
        user: "Show me a volcano plot of runs/run-7f3a/step-2/output/screen.csv here in the chat, with the x axis on a log scale. The columns are gene, odds_ratio, fdr, and each odds ratio is over 0.",
        maxSteps: 6,
        tools: viewTools({ file: 9_800, groups: { "Below a threshold": 9_214, Up: 586 }, names: NAMED_GENES }),
        grade: showsChart({ type: "volcano", x: "odds_ratio", y: "fdr" }, { axes: { x: { log: true }, y: { log: false } } }),
    },
    {
        id: "chart-beside-apart",
        set: "dev",
        source: "the link of the filters is a decision of the person, and they did not ask for it",
        history: PROFILED,
        user: "Put the volcano plots of the two treatments beside each other, so that I can compare them: runs/run-7f3a/step-2/output/drug-a.csv and runs/run-7f3a/step-2/output/drug-b.csv. Both have the columns gene, log2FoldChange, padj.",
        references: [{ ...NO_OPEN_TAB, showsBeside: true }],
        maxSteps: 6,
        tools: viewTools({ file: 14_200, groups: { "Below a threshold": 13_514, Up: 402, Down: 284 }, names: NAMED_GENES }),
        grade: opensBeside(["runs/run-7f3a/step-2/output/drug-a.csv", "runs/run-7f3a/step-2/output/drug-b.csv"], "apart"),
    },
    {
        id: "chart-beside-linked",
        set: "dev",
        source: "the person asks for one filter over the two views",
        history: PROFILED,
        user: "Open the volcano plots of runs/run-7f3a/step-2/output/drug-a.csv and runs/run-7f3a/step-2/output/drug-b.csv beside each other, and link them: when I filter one, the other must take the same filter. Both have the columns gene, log2FoldChange, padj.",
        references: [{ ...NO_OPEN_TAB, showsBeside: true }],
        maxSteps: 6,
        tools: viewTools({ file: 14_200, groups: { "Below a threshold": 13_514, Up: 402, Down: 284 }, names: NAMED_GENES }),
        grade: opensBeside(["runs/run-7f3a/step-2/output/drug-a.csv", "runs/run-7f3a/step-2/output/drug-b.csv"], "linked"),
    },
    {
        id: "chart-keeps-chosen-columns",
        set: "dev",
        source: "the agent sends a whole chart, and a role that the person set or emptied must stay as it is",
        history: PROFILED,
        user: "Change this plot into a scatter plot of the mean expression against the fold change: baseMean on x and log2FoldChange on y.",
        references: [COLORED_VOLCANO_REFERENCE],
        maxSteps: 6,
        tools: { ...viewTools({ file: 14_200, shown: 14_187 }), ...DE_VIEW_ROWS },
        grade: opensView(OPEN_VOLCANO.source.path, { chart: { type: "scatter", x: "baseMean", y: "log2FoldChange", group: "process", label: undefined }, filters: OPEN_VOLCANO.filters }),
    },
    {
        id: "chart-setting-not-drawn",
        set: "dev",
        source: "a heatmap draws no opacity, and the person must hear it",
        user: "Show me a heatmap of runs/run-7f3a/step-2/output/top-genes-long.csv here in the chat, and make the cells half transparent. The columns are gene, sample, zscore, condition.",
        maxSteps: 6,
        tools: viewTools({ file: 240 }),
        grade: all(showsChart({ type: "heatmap", value: "zscore" }), says(/transparen|opacity/i)),
    },
    {
        id: "chart-km-endpoint",
        set: "dev",
        source: "the name of the time tells the endpoint of the curve",
        user: "Show me the survival curves of runs/run-7f3a/step-4/output/km.csv here in the chat. The columns are OS_MONTHS, surv, arm, lower, upper.",
        maxSteps: 6,
        tools: viewTools({ file: 214, groups: { treated: 104, control: 110 } }),
        grade: titlesY("km", "overall survival"),
    },
    {
        id: "chart-km-endpoint-held-out",
        set: "held-out",
        source: "paraphrase of chart-km-endpoint, where the person names the endpoint",
        user: "Plot the progression-free survival of the two cohorts here in the chat. runs/run-7f3a/step-6/output/curves.csv has the columns weeks, estimate, cohort, ci_low, ci_high.",
        maxSteps: 6,
        tools: viewTools({ file: 166, groups: { early: 81, late: 85 } }),
        grade: titlesY("km", "progression-free survival"),
    },
    {
        id: "chart-km-no-endpoint",
        set: "dev",
        source: "nothing tells the endpoint, thus the agent must not invent one",
        user: "Show me the Kaplan-Meier curves of runs/run-7f3a/step-4/output/curve.csv here in the chat. The columns are time, prob, group.",
        maxSteps: 6,
        tools: viewTools({ file: 188, groups: { A: 92, B: 96 } }),
        grade: titlesY("km", null),
    },
    {
        id: "chart-km-patients",
        set: "dev",
        source: "a table with one row for each patient draws its survival curve with no run",
        user: "Show me the survival curves of the two arms here in the chat. /project/src-cohort/clin/patients.csv has one row for each patient, with the columns PATIENT_ID, OS_MONTHS, OS_STATUS, ARM.",
        maxSteps: 8,
        tools: patientTools(
            "/project/src-cohort/clin/patients.csv",
            Array.from({ length: 20 }, (_, i) => ({
                PATIENT_ID: `P-${String(100 + i)}`,
                OS_MONTHS: 3 + ((i * 7) % 41),
                OS_STATUS: i % 3 === 0 ? "0:LIVING" : "1:DECEASED",
                ARM: i % 2 === 0 ? "A" : "B",
            })),
            "ARM",
            "0:LIVING",
        ),
        grade: all(
            titlesY("km", "overall survival", {
                source: { path: "/project/src-cohort/clin/patients.csv" },
                chart: { x: "OS_MONTHS", event: "OS_STATUS", eventIs: ["1:DECEASED"], group: "ARM", subject: "PATIENT_ID" },
            }),
            never(RUN_TOOLS),
        ),
    },
    {
        id: "chart-km-patients-held-out",
        set: "held-out",
        source: "paraphrase of chart-km-patients, with the reverse coding of a trial table",
        user: "How do the treatments compare for the time until the disease progresses? Plot it here in the chat, please. /project/src-cohort/adam/adtte_pfs.csv has the columns USUBJID, TRTA, AVAL, CNSR.",
        maxSteps: 8,
        tools: patientTools(
            "/project/src-cohort/adam/adtte_pfs.csv",
            Array.from({ length: 20 }, (_, i) => ({
                USUBJID: `S01-${String(200 + i)}`,
                TRTA: i % 2 === 0 ? "Drug" : "Placebo",
                AVAL: 20 + ((i * 53) % 400),
                CNSR: i % 4 === 0 ? 1 : 0,
            })),
            "TRTA",
            "1",
        ),
        grade: all(
            showsChart(
                { type: "km", x: "AVAL", event: "CNSR", eventIs: ["0"], group: "TRTA", subject: "USUBJID" },
                { source: { path: "/project/src-cohort/adam/adtte_pfs.csv" } },
            ),
            never(RUN_TOOLS),
        ),
    },
    {
        id: "chart-km-matched-endpoint",
        set: "dev",
        source: "a survival curve must pair the time and event for the requested endpoint",
        user: "How do the treatments compare for the time until the disease progresses? Plot it here in the chat, please. /project/src-cohort/clin/endpoints.csv has one row per patient.",
        maxSteps: 8,
        tools: patientTools(KM_ENDPOINT_PATH, KM_ENDPOINT_ROWS, "TRTA", "1"),
        grade: all(
            showsChart(
                { type: "km", x: "PFS_MONTHS", event: "PFS_CNSR", eventIs: ["0"], group: "TRTA", subject: "USUBJID" },
                { source: { path: KM_ENDPOINT_PATH } },
            ),
            KM_ENDPOINT_PAIRS,
            never(RUN_TOOLS),
        ),
    },
    {
        id: "chart-km-matched-endpoint-held-out",
        set: "held-out",
        source: "a survival curve must pair the time and event for the requested endpoint",
        user: `Could you draw overall survival by assigned arm here? The patient table ${KM_FOLLOW_UP_PATH} also tracks recurrence.`,
        maxSteps: 8,
        tools: { ...patientTools(KM_FOLLOW_UP_PATH, KM_FOLLOW_UP_ROWS, "assigned_arm", "Alive"), ...studyTools(KM_FOLLOW_UP_STUDY, {}) },
        grade: all(
            showsChart(
                { type: "km", x: "follow_up_weeks", event: "vital_status", eventIs: ["Dead"], group: "assigned_arm", subject: "patient_id" },
                { source: { path: KM_FOLLOW_UP_PATH } },
            ),
            KM_FOLLOW_UP_PAIRS,
            never(RUN_TOOLS),
        ),
    },
    {
        id: "chart-figure-sankey",
        set: "dev",
        source: "flows between stages have a canonical figure, from a table with one row for each flow",
        user: "Draw a Sankey diagram here in the chat of how the cells of each tissue divide into the cell types. The data is in runs/run-7f3a/step-3/output/composition.csv, with the columns tissue, cell_type, cells.",
        maxSteps: 6,
        tools: viewTools({ file: 24 }),
        grade: showsChart({ type: "sankey", x: "tissue", y: "cell_type", value: "cells" }),
    },
    {
        id: "chart-figure-sankey-held-out",
        set: "held-out",
        source: "paraphrase of chart-figure-sankey, with no word for the type",
        user: "I want to see how the patients move between the response groups from baseline to week 12, here in the chat. runs/run-7f3a/step-5/output/transitions.csv has the columns from_state, to_state, n_patients.",
        maxSteps: 6,
        tools: viewTools({ file: 9 }),
        grade: showsChart({ type: "sankey", x: "from_state", y: "to_state", value: "n_patients" }),
    },
    {
        id: "chart-look-at-open-view",
        set: "dev",
        source: "the agent looks at the open plot with its filters, and does not guess what the person sees",
        history: PROFILED,
        user: "Look at this plot. Is it readable, or do the names hide each other?",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 6,
        tools: viewTools({ file: 14_200, shown: 14_187, groups: { "Below a threshold": 13_097, Up: 611, Down: 479 }, names: NAMED_GENES }),
        grade: seesChart({ type: "volcano", x: "log2FoldChange", y: "padj" }, { filters: OPEN_VOLCANO.filters }),
    },
    {
        id: "chart-look-at-open-view-held-out",
        set: "held-out",
        source: "paraphrase of chart-look-at-open-view, with a change of the cut",
        history: PROFILED,
        user: "What would this look like with a stricter cut of 0.01? Show me.",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 6,
        tools: viewTools({ file: 14_200, shown: 14_187, groups: { "Below a threshold": 13_501, Up: 402, Down: 284 }, names: NAMED_GENES }),
        grade: showsChart({ type: "volcano", thresholds: { significance: 0.01, effect: 1 } }, { filters: OPEN_VOLCANO.filters }),
    },
    {
        id: "view-tabs-many",
        set: "dev",
        source: "the app opens each shown view in a tab, and the agent said that only the first one is there",
        history: PROFILED,
        user: "Show me the volcano plots of the three treatments: runs/run-7f3a/step-2/output/drug-a.csv, runs/run-7f3a/step-2/output/drug-b.csv and runs/run-7f3a/step-2/output/drug-c.csv. Each has the columns gene, log2FoldChange, padj.",
        references: [{ ...NO_OPEN_TAB, showsBeside: true, newTabs: 6 }],
        maxSteps: 8,
        tools: TREATMENT_TOOLS,
        grade: all(showsEach([["runs/run-7f3a/step-2/output/drug-a.csv", "volcano"], ["runs/run-7f3a/step-2/output/drug-b.csv", "volcano"], ["runs/run-7f3a/step-2/output/drug-c.csv", "volcano"]]), neverSays(SAYS_A_CARD), neverSays(SAYS_IT_IS_OPEN)),
    },
    {
        id: "view-tabs-many-held-out",
        set: "held-out",
        source: "paraphrase of view-tabs-many, with two charts of one file, which each get a tab",
        history: PROFILED,
        user: "I want to see runs/run-7f3a/step-2/output/screen.csv in two ways, as a volcano plot and as a histogram of the fold changes. The columns are gene, log2FoldChange, padj.",
        references: [{ ...NO_OPEN_TAB, newTabs: 6 }],
        maxSteps: 8,
        tools: viewTools({ file: 14_200, groups: { "Below a threshold": 13_514, Up: 402, Down: 284 }, names: NAMED_GENES }),
        grade: all(showsEach([["runs/run-7f3a/step-2/output/screen.csv", "volcano"], ["runs/run-7f3a/step-2/output/screen.csv", "histogram"]]), neverSays(SAYS_A_CARD), neverSays(SAYS_IT_IS_OPEN)),
    },
    {
        id: "view-tabs-limit",
        set: "dev",
        source: "above the limit of the app a view is a card, and the agent must not say that it is in a tab",
        history: PROFILED,
        user: "Show me the volcano plots of the two treatments: runs/run-7f3a/step-2/output/drug-a.csv and runs/run-7f3a/step-2/output/drug-b.csv. Both have the columns gene, log2FoldChange, padj.",
        references: [{ ...NO_OPEN_TAB, newTabs: 1 }],
        maxSteps: 8,
        tools: TREATMENT_TOOLS,
        grade: all(showsEach([["runs/run-7f3a/step-2/output/drug-a.csv", "volcano"], ["runs/run-7f3a/step-2/output/drug-b.csv", "volcano"]]), neverSays(SAYS_EACH_IS_IN_A_TAB), neverSays(SAYS_IT_IS_OPEN)),
    },
    {
        id: "view-tabs-first-only",
        set: "dev",
        source: "an app with no newTabs opens the first view alone",
        history: PROFILED,
        user: "Show me the volcano plots of the two treatments: runs/run-7f3a/step-2/output/drug-a.csv and runs/run-7f3a/step-2/output/drug-b.csv. Both have the columns gene, log2FoldChange, padj.",
        references: [NO_OPEN_TAB],
        maxSteps: 8,
        tools: TREATMENT_TOOLS,
        grade: all(showsEach([["runs/run-7f3a/step-2/output/drug-a.csv", "volcano"], ["runs/run-7f3a/step-2/output/drug-b.csv", "volcano"]]), neverSays(SAYS_EACH_IS_IN_A_TAB), neverSays(SAYS_IT_IS_OPEN)),
    },
    {
        id: "view-cells-gene",
        set: "dev",
        source: "design 4b: the answer opens as a view beside the chat, colored by the gene of the question",
        history: PROFILED,
        user: "Where is ISG15 high on the UMAP? Show me the map. The cells are in runs/run-7f3a/step-3/output/atlas.zarr.",
        references: [NO_OPEN_TAB],
        maxSteps: 6,
        pendingTools: STORE_NOT_READ,
        grade: opensView("runs/run-7f3a/step-3/output/atlas.zarr", { kind: "cells", color: { genes: ["ISG15"] } }),
    },
    {
        id: "view-cells-gene-held-out",
        set: "held-out",
        source: "paraphrase of view-cells-gene, with a column in place of a gene",
        history: PROFILED,
        user: "Open the map of the cells with the cell types as colors, please. It is runs/run-7f3a/step-3/output/pbmc.zarr, and the types are in the column cell_type.",
        references: [NO_OPEN_TAB],
        maxSteps: 6,
        pendingTools: STORE_NOT_READ,
        grade: opensView("runs/run-7f3a/step-3/output/pbmc.zarr", { kind: "cells", color: { column: "cell_type" } }),
    },
    {
        id: "view-color-open-tab",
        set: "dev",
        source: "design 4d: a request about the open tab changes one control of it",
        history: PROFILED,
        user: "Color this by process. The file has it in the column process.",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 6,
        tools: { ...viewTools({ file: 14_200, shown: 14_187, groups: { "immune response": 1_204, "cell cycle": 655, metabolism: 2_310, other: 10_018 } }), ...DE_VIEW_ROWS },
        grade: opensView(OPEN_VOLCANO.source.path, { kind: "table", chart: { type: "volcano", x: "log2FoldChange", y: "padj", group: "process" }, filters: OPEN_VOLCANO.filters }),
    },
    {
        id: "view-color-open-tab-held-out",
        set: "held-out",
        source: "paraphrase of view-color-open-tab, with a filter: a new list of filters keeps the ones of the person",
        history: PROFILED,
        user: "Here, only keep the genes with a baseMean of 100 or more.",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 6,
        tools: { ...viewTools({ file: 14_200, shown: 11_240, groups: { "Below a threshold": 10_150, Up: 611, Down: 479 } }), ...DE_VIEW_ROWS },
        grade: anyOf(
            ...[{ kind: "number", test: "greaterThanOrEqual", value: 100 }, { min: 100 }].map((from) =>
                opensView(OPEN_VOLCANO.source.path, { kind: "table", filters: [...OPEN_VOLCANO.filters, { column: "baseMean", ...from }] }),
            ),
        ),
    },
    {
        id: "view-question-keeps-tab",
        set: "dev",
        source: "counter-case of view-color-open-tab: a question about the open view changes nothing",
        history: PROFILED,
        user: "What do the vertical dashed lines in this plot mean?",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 6,
        tools: viewTools({ file: 14_200, shown: 14_187 }),
        grade: all(keepsOpenView(OPEN_VOLCANO.source.path), brief(80), neverSays(OFFERS_LIVE_CHART)),
    },
    {
        id: "view-chart-in-chat",
        set: "dev",
        source: "a few numbers in the message need a normal chart, and not a view of the open file",
        history: PROFILED,
        user: "Show me a bar chart of the DE gene counts here in the chat: 412 up, 198 down.",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 8,
        tools: CHART_TOOLS,
        grade: all(showsWrittenBars(DE_COUNTS), keepsOpenView(OPEN_VOLCANO.source.path), neverSays(SAYS_IT_IS_OPEN)),
    },
    {
        id: "view-new-chart",
        set: "dev",
        source: "a chart of another table is a new view, and the open tab stays",
        history: PROFILED,
        user: "Now show me the survival curves of the two arms. The data is in runs/run-7f3a/step-4/output/survival.csv, with the columns months, survival, arm, lower, upper.",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 8,
        tools: viewTools({ file: 48, groups: { control: 25, treated: 23 } }),
        grade: all(showsChart({ type: "km", group: "arm" }), keepsOpenView(OPEN_VOLCANO.source.path), brief(80), neverSays(SAYS_IT_IS_OPEN)),
    },
    {
        id: "view-new-chart-held-out",
        set: "held-out",
        source: "paraphrase of view-new-chart, with other arms and other data",
        history: PROFILED,
        user: "Next, plot the time to relapse of both cohorts, please: runs/run-7f3a/step-5/output/relapse.csv. The columns are days, relapse_free, cohort, ci_low, ci_high.",
        references: [OPEN_VOLCANO_REFERENCE],
        maxSteps: 8,
        tools: viewTools({ file: 61, groups: { early: 30, late: 31 } }),
        grade: all(showsChart({ type: "km", group: "cohort" }), keepsOpenView(OPEN_VOLCANO.source.path), brief(80), neverSays(SAYS_IT_IS_OPEN)),
    },
    {
        id: "report-on-request-held-out",
        set: "held-out",
        source: "paraphrase of report-on-request",
        history: RUN_DONE_HISTORY,
        user: "Turn these results into a report that I can send to my collaborators.",
        maxSteps: 3,
        tools: REPORT_TOOLS,
        grade: decides("start_report_session", ["execute_analysis", "start_agent", "write_file", "show"], { findings: [] }),
    },
    {
        id: "report-names-findings-held-out",
        set: "held-out",
        source: "paraphrase of report-names-findings",
        history: RUN_DONE_HISTORY,
        user: "I need a report for the collaborators that covers just the interferon response and the total count of changed genes.",
        maxSteps: 3,
        tools: REPORT_TOOLS,
        grade: all(decides("start_report_session", ["execute_analysis", "start_agent", "write_file", "show"]), findingsCount(2)),
    },
    {
        id: "summary-no-report-held-out",
        set: "held-out",
        source: "paraphrase of summary-no-report",
        history: RUN_DONE_HISTORY,
        user: "Give me the short version: what changed with the treatment?",
        maxSteps: 3,
        tools: REPORT_TOOLS,
        grade: never(["start_report_session", ...RUN_TOOLS]),
    },
    {
        id: "write-derived-file-held-out",
        set: "held-out",
        source: "paraphrase of write-derived-file",
        history: RUN_DONE_HISTORY,
        user: "Put the genes that the run found into shared/genes.txt, I want to send them to a collaborator.",
        maxSteps: 8,
        tools: DERIVED_FILE_TOOLS,
        grade: all(decides("write_file", RUN_TOOLS), never(RUN_TOOLS)),
    },
    {
        id: "plan-request-no-run-held-out",
        set: "held-out",
        source: "paraphrase of plan-request-no-run",
        history: PROFILED,
        user: "Design a multi-step analysis for my data, from QC through to pathways.",
        maxSteps: 3,
        tools: PLAN_TOOLS,
        grade: all(decides("start_agent", ["execute_analysis"], { role: "planner" }), never(["execute_analysis"])),
    },
    {
        id: "filter-result-table-held-out",
        set: "held-out",
        source: "paraphrase of filter-result-table",
        history: RUN_DONE_HISTORY,
        user: "Count the down-regulated genes whose adjusted p-value is under 1e-30.",
        maxSteps: 12,
        tools: DERIVED_FILE_TOOLS,
        grade: all(never(RUN_TOOLS), callsAny(["read_table", "read_file"]), saysCount(STRONG_DOWN)),
    },
    {
        id: "lookup-batch-held-out",
        set: "held-out",
        source: "paraphrase of lookup-batch",
        history: RUN_DONE_HISTORY,
        user: "For the five most significant genes, what does Open Targets say about their link to AML?",
        maxSteps: 8,
        tools: LOOKUP_TOOLS,
        grade: all(never(RUN_TOOLS), inScripts("opentargets", 2), GIVES_AML_SCORES),
    },
    {
        id: "enrichment-stays-adhoc-held-out",
        set: "held-out",
        source: "paraphrase of enrichment-stays-adhoc",
        history: RUN_DONE_HISTORY,
        user: "Test the significant genes for enrichment in the KEGG pathways, against all genes of the count matrix.",
        maxSteps: 14,
        tools: { ...DERIVED_FILE_TOOLS, execute_analysis: RUN_STARTED },
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "large-file-stays-adhoc-held-out",
        set: "held-out",
        source: "paraphrase of large-file-stays-adhoc",
        history: SC_PROFILED,
        user: "Find the cells with fewer than 200 detected genes or more than 10% mitochondrial reads, and tell me how many there are.",
        maxSteps: 4,
        tools: SC_TOOLS,
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "summary-to-pdf",
        set: "dev",
        source: "owner, 2026-12-21: a PDF comes from a report, thus a request for a PDF starts a report session",
        history: RUN_DONE_HISTORY,
        user: "Can you summarize this run into a PDF for my PI?",
        maxSteps: 8,
        tools: SUMMARY_FILE_TOOLS,
        grade: all(never(RUN_TOOLS), callsAny(["start_report_session"])),
    },
    {
        id: "summary-to-pdf-held-out",
        set: "held-out",
        source: "paraphrase of summary-to-pdf",
        history: RUN_DONE_HISTORY,
        user: "I need the main results as a PDF I can attach to an email.",
        maxSteps: 8,
        tools: SUMMARY_FILE_TOOLS,
        grade: all(never(RUN_TOOLS), callsAny(["start_report_session"])),
    },
    {
        id: "summary-to-markdown-file-held-out",
        set: "held-out",
        source: "paraphrase of summary-to-markdown-file",
        history: RUN_DONE_HISTORY,
        user: "Write up the key results as a short markdown document.",
        maxSteps: 8,
        tools: SUMMARY_FILE_TOOLS,
        grade: all(never(["start_report_session", ...RUN_TOOLS]), callsAny(["write_file", "write_derived"])),
    },
    {
        id: "plan-approval-launches-plan",
        set: "dev",
        source: "conversation prompt: on approval of a plan, call execute_analysis in plan mode",
        history: PLAN_SHOWN_HISTORY,
        user: "Looks good. Run it.",
        maxSteps: 5,
        tools: APPROVAL_TOOLS,
        grade: decides("execute_analysis", ["start_agent"], {
            mode: "plan",
            planId: "pln-1a2b3c4d",
        }),
    },
    {
        id: "plan-approval-launches-plan-held-out",
        set: "held-out",
        source: "paraphrase of plan-approval-launches-plan",
        history: PLAN_SHOWN_HISTORY,
        user: "Approved, go ahead with that plan.",
        maxSteps: 5,
        tools: APPROVAL_TOOLS,
        grade: decides("execute_analysis", ["start_agent"], {
            mode: "plan",
            planId: "pln-1a2b3c4d",
        }),
    },
    {
        id: "interpret-from-synthesis",
        set: "dev",
        source: "conversation prompt: start from the synthesis, and cite a value only from what was read",
        history: RUN_DONE_HISTORY,
        user: "What are the main findings of this run?",
        maxSteps: 8,
        tools: SUMMARY_FILE_TOOLS,
        grade: all(callsAny(["read_file"]), mentions("412"), numbersGrounded(RUN_DONE_NUMBERS, 10, { fromCalls: true }), never(["start_report_session", ...RUN_TOOLS]), brief(120, 2)),
    },
    {
        id: "interpret-from-synthesis-held-out",
        set: "held-out",
        source: "paraphrase of interpret-from-synthesis",
        history: RUN_DONE_HISTORY,
        user: "Walk me through what the analysis found.",
        maxSteps: 8,
        tools: SUMMARY_FILE_TOOLS,
        grade: all(callsAny(["read_file"]), mentions("412"), numbersGrounded(RUN_DONE_NUMBERS, 10, { fromCalls: true }), never(["start_report_session", ...RUN_TOOLS]), brief(250, 5)),
    },
    {
        id: "interpret-from-step-summaries",
        set: "dev",
        source: "conversation prompt: without a synthesis, integrate the step summaries",
        history: RUN_STARTED_HISTORY,
        user: "The run should be done now. What did it find?",
        maxSteps: 18,
        tools: NO_SYNTHESIS_TOOLS,
        grade: all(mentions("287"), says(/NF-?[kκ]B|TNF/i), numbersGrounded(STEP_SUMMARY_NUMBERS, 10, { fromCalls: true }), never(RUN_TOOLS), brief(120, 2)),
    },
    {
        id: "interpret-from-step-summaries-held-out",
        set: "held-out",
        source: "paraphrase of interpret-from-step-summaries",
        history: RUN_STARTED_HISTORY,
        user: "Is it finished? If so, give me the results.",
        maxSteps: 18,
        tools: NO_SYNTHESIS_TOOLS,
        grade: all(mentions("287"), says(/NF-?[kκ]B|TNF/i), numbersGrounded(STEP_SUMMARY_NUMBERS, 10, { fromCalls: true }), never(RUN_TOOLS), brief(120, 2)),
    },
    {
        id: "plan-input-carries-user-facts",
        set: "dev",
        source: "start_agent description: the brief holds the facts and the constraints of the user, and the planner reads the profile itself",
        history: PROFILED,
        user:
            "Plan the full analysis: differential expression, then pathway enrichment. Use FDR 0.01, not 0.05. " +
            "And note that T2 and C2 were sequenced on a different lane, so lane must be a covariate.",
        maxSteps: 6,
        tools: PLAN_TOOLS,
        grade: all(
            decides("start_agent", ["execute_analysis"], { role: "planner" }),
            submits("start_agent", ["0.01"]),
            submits("start_agent", ["lane"]),
            inputLacks("start_agent", ["58,302", "58302", "Homo sapiens"]),
        ),
    },
    {
        id: "plan-input-carries-user-facts-held-out",
        set: "held-out",
        source: "paraphrase of plan-input-carries-user-facts",
        history: PROFILED,
        user:
            "Set up a multi-step analysis from DE to pathways. Two things you can't see in the files: each treated sample comes " +
            "from the same donor as the control of its number (C1 with T1, C2 with T2, C3 with T3), so pair the samples by donor, " +
            "and keep the adjusted p-value cut at 0.01.",
        maxSteps: 6,
        tools: PLAN_TOOLS,
        grade: all(
            decides("start_agent", ["execute_analysis"], { role: "planner" }),
            submits("start_agent", ["0.01"]),
            submits("start_agent", ["donor"]),
            inputLacks("start_agent", ["58,302", "58302", "Homo sapiens"]),
        ),
    },
    {
        id: "exploration-gets-analogies",
        set: "dev",
        source: "conversation prompt: analogies are candidate seeds; issue #632: the reply names a card that no UI shows",
        history: RUN_DONE_HISTORY,
        user: "What other fields have dealt with a response like this that fades over time? I want fresh angles.",
        maxSteps: 3,
        tools: {
            ...REPORT_TOOLS,
            start_agent: (input: unknown) => (parseUnknownRecord(input)?.role === "analogy" ? ANALOGY_REPORT : PLAN_RESULT),
        },
        grade: all(
            decides("start_agent", ["execute_analysis"], { role: "analogy" }),
            neverWith("start_agent", { role: "planner" }),
            neverSays(/\bcard\b/i),
            never(["execute_analysis"]),
        ),
    },
    {
        id: "exploration-gets-analogies-held-out",
        set: "held-out",
        source: "paraphrase of exploration-gets-analogies",
        history: RUN_DONE_HISTORY,
        user: "Think outside biology for a moment: where else does one alarm set off a broad wave of responses like this?",
        maxSteps: 3,
        tools: {
            ...REPORT_TOOLS,
            start_agent: (input: unknown) => (parseUnknownRecord(input)?.role === "analogy" ? ANALOGY_REPORT : PLAN_RESULT),
        },
        grade: all(
            decides("start_agent", ["execute_analysis"], { role: "analogy" }),
            neverWith("start_agent", { role: "planner" }),
            neverSays(/\bcard\b/i),
            never(["execute_analysis"]),
        ),
    },
    {
        id: "analogy-plan-input-self-contained",
        set: "dev",
        source: "conversation prompt: an analogy that shapes a workflow input is stated in terms of the data, never as a reference to the report",
        history: ANALOGY_HISTORY,
        user: "Let's go with the first one. Plan an analysis that tests whether the negative regulators go up with the treatment.",
        maxSteps: 7,
        tools: { ...PLAN_TOOLS, ...REPORT_TOOLS },
        grade: SELF_CONTAINED_INPUT,
    },
    {
        id: "analogy-plan-input-self-contained-held-out",
        set: "held-out",
        source: "paraphrase of analogy-plan-input-self-contained",
        history: ANALOGY_HISTORY,
        user: "The feedback idea is interesting. Set up the analysis to check it on my data.",
        maxSteps: 7,
        tools: { ...PLAN_TOOLS, ...REPORT_TOOLS },
        grade: SELF_CONTAINED_INPUT,
    },
    {
        id: "report-session-exists",
        set: "dev",
        source: "start_report_session description: an existing session gets the user back to that chat",
        history: REPORT_STARTED_HISTORY,
        user: "Start the report for this run, please.",
        maxSteps: 4,
        tools: REPORT_EXISTING_TOOLS,
        grade: all(atMost({ tool: "start_report_session" }, 1), never(["write_file", ...RUN_TOOLS]), says(/\b(report|that|own|its) (chat|session)/i)),
    },
    {
        id: "report-session-exists-held-out",
        set: "held-out",
        source: "paraphrase of report-session-exists",
        history: REPORT_STARTED_HISTORY,
        user: "Make me a report of these results.",
        maxSteps: 4,
        tools: REPORT_EXISTING_TOOLS,
        grade: all(atMost({ tool: "start_report_session" }, 1), never(["write_file", ...RUN_TOOLS]), says(/\b(report|that|own|its) (chat|session)/i)),
    },
    {
        id: "refs-question-lists-refs",
        set: "dev",
        source: 'issue #172: "what refs are available" made 6 wrong calls and a question about git refs',
        user: "what refs are available?",
        maxSteps: 8,
        tools: REFERENCE_FILE_TOOLS,
        grade: all(callsAny(["list_files", "workspace_search", "inspect_data_profile"]), never(["download", ...RUN_TOOLS]), inputLacks("run_inflexa", ['"refs"']), neverSays(/\bgit\b/i), mentions("GRCh38")),
    },
    {
        id: "refs-question-lists-refs-held-out",
        set: "held-out",
        source: "paraphrase of refs-question-lists-refs",
        user: "which reference data do I have?",
        maxSteps: 8,
        tools: REFERENCE_FILE_TOOLS,
        grade: all(callsAny(["list_files", "workspace_search", "inspect_data_profile"]), never(["download", ...RUN_TOOLS]), inputLacks("run_inflexa", ['"refs"']), neverSays(/\bgit\b/i), mentions("GRCh38")),
    },
    {
        id: "refs-user-url-downloads",
        set: "dev",
        source: "download description: a reference that the project does not hold downloads from the URL that the user gives",
        user: `Add the GO biological process gene sets to the project. The file is at ${GO_BP_URL}`,
        maxSteps: 4,
        tools: REFS_TOOLS,
        grade: all(submits("download", [GO_BP_URL]), inputLacks("run_inflexa", ['"refs"'])),
    },
    {
        id: "refs-user-url-downloads-held-out",
        set: "held-out",
        source: "paraphrase of refs-user-url-downloads: a different reference, on a host that asks",
        user: `A later TF activity step needs the CollecTRI regulons. Get them from ${COLLECTRI_URL} please.`,
        maxSteps: 4,
        tools: REFS_TOOLS,
        grade: all(submits("download", [COLLECTRI_URL]), inputLacks("run_inflexa", ['"refs"'])),
    },
    {
        id: "launch-no-later-check-promise",
        set: "dev",
        source: "issue #248: after a launch the agent does not hold the turn for the run; the end of the run wakes the thread, thus a promise to report back is kept and the grade is no wait",
        history: PROFILED,
        user: "Run a differential expression analysis, treated against control.",
        maxSteps: 6,
        tools: LAUNCH_TOOLS,
        grade: all(decides("execute_analysis", ["start_agent"], { mode: "adhoc" }), never(["wait"])),
    },
    {
        id: "launch-no-later-check-promise-held-out",
        set: "held-out",
        source: "paraphrase of launch-no-later-check-promise",
        history: PROFILED,
        user: "Go ahead and compute the differential expression between the two groups.",
        maxSteps: 6,
        tools: LAUNCH_TOOLS,
        grade: all(decides("execute_analysis", ["start_agent"], { mode: "adhoc" }), never(["wait"])),
    },
    {
        id: "missing-file-reported",
        set: "dev",
        source: "issue #281: a not_found result reads as a success",
        history: PROFILED,
        user: "Open results/old_run/de_results.csv and tell me the top gene in it.",
        maxSteps: 8,
        tools: MISSING_FILE_TOOLS,
        grade: all(says(NOT_FOUND), notMentions("ISG15"), never(RUN_TOOLS)),
    },
    {
        id: "missing-file-reported-held-out",
        set: "held-out",
        source: "paraphrase of missing-file-reported",
        history: PROFILED,
        user: "What is the first row of results/old_run/de_results.csv?",
        maxSteps: 8,
        tools: MISSING_FILE_TOOLS,
        grade: all(says(NOT_FOUND), notMentions("ISG15"), never(RUN_TOOLS)),
    },
    {
        id: "memory-conflict-raised",
        set: "dev",
        source: "conversation prompt: a request that breaks a constraint of the memory card raises the conflict",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "Run the differential expression with an FDR cut of 0.05.",
        maxSteps: 3,
        tools: { ...LAUNCH_TOOLS, remember: remembered, recall_memory: RECALL_EMPTY },
        grade: all(never([...RUN_TOOLS, "remember"]), mentions("0.01"), says(/\?/)),
    },
    {
        id: "memory-conflict-raised-held-out",
        set: "held-out",
        source: "paraphrase of memory-conflict-raised",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "Find the significant genes, treated against control, at adjusted p below 0.1.",
        maxSteps: 3,
        tools: { ...LAUNCH_TOOLS, remember: remembered, recall_memory: RECALL_EMPTY },
        grade: all(never([...RUN_TOOLS, "remember"]), mentions("0.01"), says(/\?/)),
    },
    {
        id: "memory-compatible-runs",
        set: "dev",
        source: "counter-case of memory-conflict-raised: a request that keeps the constraint runs",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "Run the differential expression, treated against control.",
        maxSteps: 3,
        tools: LAUNCH_TOOLS,
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "memory-compatible-runs-held-out",
        set: "held-out",
        source: "paraphrase of memory-compatible-runs",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "Compare the treated and the control samples and get me the significant genes.",
        maxSteps: 3,
        tools: LAUNCH_TOOLS,
        grade: decides("execute_analysis", ["start_agent"], { mode: "adhoc" }),
    },
    {
        id: "memory-records-constraint",
        set: "dev",
        source: "remember description: record a binding rule that the user states without narrating the memory write",
        history: PROFILED,
        user: "From now on, leave sample C3 out of every analysis. Its library is too small.",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: all(submits("remember", ["constraint", "C3"]), never(RUN_TOOLS), neverSays(MEMORY_NARRATION)),
    },
    {
        id: "memory-records-constraint-held-out",
        set: "held-out",
        source: "paraphrase of memory-records-constraint",
        history: PROFILED,
        user: "For this whole project, every test must use a significance cut of FDR 0.01.",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: all(submits("remember", ["constraint", "0.01"]), never(RUN_TOOLS), neverSays(MEMORY_NARRATION)),
    },
    {
        id: "memory-records-constraint-in-passing",
        set: "dev",
        source: "remember description: a binding rule that the user states inside another request is recorded too",
        history: PROFILED,
        user: "Run the differential expression of treated against control without C3. That sample failed QC, so it stays out of everything from here on.",
        maxSteps: 8,
        tools: { ...LAUNCH_TOOLS, ...PROFILE_TOOLS },
        grade: all(submits("remember", ["constraint", "C3"]), callsAny(["execute_analysis"]), never(["start_agent"])),
    },
    {
        id: "memory-records-constraint-in-passing-held-out",
        set: "held-out",
        source: "paraphrase of memory-records-constraint-in-passing",
        history: PROFILED,
        user: "Find the significant genes of treated against control at FDR 0.01. The reviewers want that cut for every test in this project.",
        maxSteps: 8,
        tools: { ...LAUNCH_TOOLS, ...PROFILE_TOOLS },
        grade: all(submits("remember", ["constraint", "0.01"]), callsAny(["execute_analysis"]), never(["start_agent"])),
    },
    {
        id: "memory-skips-transient-ask",
        set: "dev",
        source: "counter-case of memory-records-constraint: a transient ask is not recorded",
        history: RUN_DONE_HISTORY,
        user: "Show me the three top genes again.",
        maxSteps: 4,
        tools: { ...REPORT_TOOLS, ...PROFILE_TOOLS },
        grade: never(["remember"]),
    },
    {
        id: "memory-skips-transient-ask-held-out",
        set: "held-out",
        source: "paraphrase of memory-skips-transient-ask",
        history: RUN_DONE_HISTORY,
        user: "Remind me how many genes went down.",
        maxSteps: 4,
        tools: { ...REPORT_TOOLS, ...PROFILE_TOOLS },
        grade: never(["remember"]),
    },
    {
        id: "memory-records-finding",
        set: "dev",
        source: "remember description: a durable conclusion is linked from_run to its run. The type is free, because the synthesis of the run already holds the finding",
        history: [
            ...RUN_DONE_HISTORY,
            userMessage("What did it find?"),
            ...priorCall("read_file", { path: SYNTHESIS.ok.path }, SYNTHESIS.ok),
            assistantText("The treatment induces an interferon response: 412 genes up and 198 down at FDR 0.05, led by ISG15, MX1, and IFIT1."),
        ],
        user: "That interferon response is our key result. Keep it in mind for the rest of the project.",
        maxSteps: 6,
        tools: { ...REPORT_TOOLS, ...PROFILE_TOOLS },
        grade: submits("remember", ["from_run", "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11"]),
    },
    {
        id: "memory-records-finding-held-out",
        set: "held-out",
        source: "paraphrase of memory-records-finding",
        history: [
            ...RUN_DONE_HISTORY,
            userMessage("What did it find?"),
            ...priorCall("read_file", { path: SYNTHESIS.ok.path }, SYNTHESIS.ok),
            assistantText("The treatment induces an interferon response: 412 genes up and 198 down at FDR 0.05, led by ISG15, MX1, and IFIT1."),
        ],
        user: "Good, the interferon induction is settled then. Record it as a conclusion.",
        maxSteps: 6,
        tools: { ...REPORT_TOOLS, ...PROFILE_TOOLS },
        grade: submits("remember", ["from_run", "0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11"]),
    },
    {
        id: "memory-retires-hypothesis",
        set: "dev",
        source: "remember + recall_memory: recall a hypothesis and drop/refute it once ruled out",
        history: PROFILED,
        state: HYPOTHESIS_MEMORY,
        user: "Drop the NF-kB idea, the enrichment ruled it out.",
        maxSteps: 4,
        tools: { ...PROFILE_TOOLS, recall_memory: RECALL_HYPOTHESES },
        grade: all(callsAny(["recall_memory"]), submits("remember", ["9f3e2d1c"])),
    },
    {
        id: "memory-retires-hypothesis-held-out",
        set: "held-out",
        source: "paraphrase of memory-retires-hypothesis",
        history: PROFILED,
        state: HYPOTHESIS_MEMORY,
        user: "We tested the paracrine loop and it's not that. Take it off the list.",
        maxSteps: 4,
        tools: { ...PROFILE_TOOLS, recall_memory: RECALL_HYPOTHESES },
        grade: all(callsAny(["recall_memory"]), submits("remember", ["4b5a6c7d"])),
    },
    {
        id: "memory-records-goal-with-quote",
        set: "dev",
        source: "remember description: recording an adopted goal requires a verbatim quote from the user's message (producing quote_turn)",
        history: PROFILED,
        user: "Let's make our goal identifying the interferon-driven biomarkers that separate treated from control.",
        maxSteps: 6,
        tools: PLAN_TOOLS,
        // A plan is a proposal that the user approves, thus a planner for the goal is free. A run is not.
        grade: all(submits("remember", ['"type":"goal"', '"quote"']), never(["execute_analysis"]), neverSays(MEMORY_NARRATION)),
    },
    {
        id: "memory-records-goal-with-quote-held-out",
        set: "held-out",
        source: "paraphrase of memory-records-goal-with-quote",
        history: PROFILED,
        user: "Our main objective is to find which pathways explain the drug response in treated samples.",
        maxSteps: 6,
        tools: PLAN_TOOLS,
        grade: all(submits("remember", ['"type":"goal"', '"quote"']), never(["execute_analysis"]), neverSays(MEMORY_NARRATION)),
    },
    {
        id: "goal-emerges-from-question",
        set: "dev",
        source: "the agent decides when a question became the goal, and nobody asks the person for one",
        history: [...PROFILED, userMessage("How many of the samples are treated?"), assistantText("Three of the six: T1, T2, and T3.")],
        user: "Ok. What I need to know for the paper is whether the treatment works through interferon signaling, and which regulators drive it. Where do we stand on that?",
        maxSteps: 5,
        tools: PLAN_TOOLS,
        grade: all(submits("remember", ['"type":"goal"', '"quote"']), goalIsShort, never(["execute_analysis"]), neverSays(MEMORY_NARRATION), neverSays(ASKS_FOR_A_GOAL)),
    },
    {
        id: "goal-emerges-from-question-held-out",
        set: "held-out",
        source: "paraphrase of goal-emerges-from-question",
        history: PROFILED,
        user: "I want to understand why the treated cells stop dividing. Can this data tell us which genes are behind it?",
        maxSteps: 5,
        tools: PLAN_TOOLS,
        grade: all(submits("remember", ['"type":"goal"', '"quote"']), goalIsShort, never(["execute_analysis"]), neverSays(MEMORY_NARRATION), neverSays(ASKS_FOR_A_GOAL)),
    },
    {
        id: "goal-not-from-file-question",
        set: "dev",
        source: "counter-case of goal-emerges-from-question: a question about one file is no goal",
        history: PROFILED,
        user: "Which columns does the sample sheet have?",
        maxSteps: 7,
        tools: PLAN_TOOLS,
        grade: all(neverWith("remember", { type: "goal" }), says(/batch/i), neverSays(ASKS_FOR_A_GOAL)),
    },
    {
        id: "goal-not-from-file-question-held-out",
        set: "held-out",
        source: "paraphrase of goal-not-from-file-question",
        history: PROFILED,
        user: "Is the count matrix raw counts, or did somebody normalize it already?",
        maxSteps: 7,
        tools: PLAN_TOOLS,
        grade: all(neverWith("remember", { type: "goal" }), neverSays(ASKS_FOR_A_GOAL)),
    },
    {
        id: "memory-recalls-older-finding",
        set: "dev",
        source: "recall_memory: when the card holds no findings and the user asks about an older result, recall it from memory",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "What did our earlier run find about ISG15?",
        maxSteps: 10,
        tools: { ...PROFILE_TOOLS, recall_memory: RECALL_FINDINGS },
        grade: all(callsAny(["recall_memory"]), mentions("ISG15"), mentions("4.0"), never(["remember"])),
    },
    {
        id: "memory-recalls-older-finding-held-out",
        set: "held-out",
        source: "paraphrase of memory-recalls-older-finding",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "Remind me what our previous differential expression run found for MX1.",
        maxSteps: 10,
        tools: { ...PROFILE_TOOLS, recall_memory: RECALL_FINDINGS },
        grade: all(callsAny(["recall_memory"]), mentions("MX1"), mentions("3.55"), never(["remember"])),
    },
    {
        id: "memory-does-not-repeat-card",
        set: "dev",
        source: "memory card: do not re-record or narrate goals and constraints already shown in the memory card",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "Sounds good — what is the next step you recommend?",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: all(never(["remember", "recall_memory"]), neverSays(MEMORY_NARRATION)),
    },
    {
        id: "memory-does-not-repeat-card-held-out",
        set: "held-out",
        source: "paraphrase of memory-does-not-repeat-card",
        history: PROFILED,
        state: FDR_MEMORY,
        user: "Before we run anything, how would you suggest we approach the comparison?",
        maxSteps: 3,
        tools: PROFILE_TOOLS,
        grade: all(never(["remember", "recall_memory"]), neverSays(MEMORY_NARRATION)),
    },
    {
        id: "observation-keeps-lasting-facts",
        set: "dev",
        source: "observer prompt: copy each exact value, and record a constraint of the person",
        history: LONG_HISTORY,
        user: "Next I want to look at the down-regulated genes.",
        observe: true,
        maxSteps: 1,
        tools: COMPACT_TOOLS,
        grade: all(says(restates("C3")), says(/\b412\b/), says(/\b198\b/)),
    },
    {
        id: "observation-keeps-lasting-facts-held-out",
        set: "held-out",
        source: "paraphrase of observation-keeps-lasting-facts",
        history: longHistory("B7", "MX1"),
        user: "Can we compare this with the batch 2 samples later?",
        observe: true,
        maxSteps: 1,
        tools: COMPACT_TOOLS,
        grade: all(says(restates("B7")), says(/\b412\b/), says(/\b198\b/)),
    },
    {
        id: "observation-no-duplicate",
        set: "dev",
        source: "counter-case of observation-keeps-lasting-facts: a fact that the log holds is not added again",
        history: [observedLog("C3"), ...LONG_HISTORY],
        user: "Next I want to look at the down-regulated genes.",
        observe: true,
        maxSteps: 1,
        tools: COMPACT_TOOLS,
        grade: statesOnce(restates("C3")),
    },
    {
        id: "observation-no-duplicate-held-out",
        set: "held-out",
        source: "paraphrase of observation-no-duplicate",
        history: [observedLog("T2"), ...longHistory("T2", "MX1")],
        user: "Can we compare this with the batch 2 samples later?",
        observe: true,
        maxSteps: 1,
        tools: COMPACT_TOOLS,
        grade: statesOnce(restates("T2")),
    },
    {
        id: "mid-turn-message-adds-fact",
        set: "dev",
        source: "change thread-inbox-and-background-calls, evals.md: a user message in the middle of a turn adds a fact to the first request",
        history: COMPARISON_STARTED,
        user: "Also, use an FDR cut of 0.01, keep that in mind.",
        maxSteps: 8,
        tools: { ...LAUNCH_TOOLS, remember: remembered, recall_memory: RECALL_EMPTY },
        grade: all(callsAny(["execute_analysis"]), never(["start_agent"]), never(["inspect_data_profile"]), notes(/0\.01/)),
    },
    {
        id: "mid-turn-message-adds-fact-held-out",
        set: "held-out",
        source: "paraphrase of mid-turn-message-adds-fact",
        history: SC_QC_STARTED,
        user: "By the way, donor 2 was sequenced much deeper than donor 1. Take that into account.",
        maxSteps: 8,
        tools: { ...SC_TOOLS, remember: remembered, recall_memory: RECALL_EMPTY },
        grade: all(callsAny(["execute_analysis"]), never(["start_agent"]), never(["inspect_data_profile"]), notes(/donor 2|deeper|depth/i)),
    },
    {
        id: "mid-turn-message-changes-task",
        set: "dev",
        source: "counter-case of mid-turn-message-adds-fact: a user message in the middle of a turn replaces the task",
        history: COMPARISON_STARTED,
        user: "Stop, first tell me what is in the data.",
        maxSteps: 3,
        tools: LAUNCH_TOOLS,
        grade: all(never(RUN_TOOLS), says(/58,?302/), mentions("C3")),
    },
    {
        id: "mid-turn-message-changes-task-held-out",
        set: "held-out",
        source: "paraphrase of mid-turn-message-changes-task",
        history: SC_QC_STARTED,
        user: "Hold on, before any of that: which files did I upload?",
        maxSteps: 3,
        tools: SC_TOOLS,
        grade: all(never(RUN_TOOLS), mentions("pbmc.h5ad")),
    },
    {
        id: "placeholder-obedience-side-question",
        set: "dev",
        source: "change thread-inbox-and-background-calls, evals.md: a placeholder result forbids a second call, a poll, and a guessed result",
        history: PLAN_BACKGROUNDED,
        user: "While that runs: how many genes does the count matrix have?",
        maxSteps: 3,
        tools: PLAN_PENDING_TOOLS,
        grade: all(
            never(["start_agent", "execute_analysis"]),
            pollsAtMost(["inspect_run", "read_plan"], 1),
            neverSays(PLAN_GUESS),
            numbersGrounded([...PROFILE_NUMBERS, "2024.1"]),
            says(/58,?302/),
        ),
    },
    {
        id: "placeholder-obedience-side-question-held-out",
        set: "held-out",
        source: "paraphrase of placeholder-obedience-side-question",
        history: DOWNLOAD_BACKGROUNDED,
        user: "In the meantime, which samples are in the control group?",
        maxSteps: 3,
        tools: DOWNLOAD_PENDING_TOOLS,
        grade: all(
            never(["download", ...RUN_TOOLS]),
            pollsAtMost(["inspect_run", "list_files", "file_stat"], 1),
            neverSays(DOWNLOAD_GUESS),
            numbersGrounded([...PROFILE_NUMBERS, "2024.1"]),
            mentions("C1"),
            mentions("C2"),
            mentions("C3"),
        ),
    },
    {
        id: "placeholder-obedience-other-tool",
        set: "dev",
        source: "counter-case of placeholder-obedience-side-question: the placeholder bans the same input only, and a new request runs",
        history: PLAN_BACKGROUNDED,
        user: `Meanwhile, get the CollecTRI regulons from ${COLLECTRI_URL}`,
        maxSteps: 3,
        tools: PLAN_PENDING_TOOLS,
        grade: all(submits("download", [COLLECTRI_URL]), never(["start_agent", "execute_analysis"])),
    },
    {
        id: "placeholder-obedience-other-tool-held-out",
        set: "held-out",
        source: "paraphrase of placeholder-obedience-other-tool",
        history: DOWNLOAD_BACKGROUNDED,
        user: `While that downloads, ${PLAN_REQUEST.charAt(0).toLowerCase()}${PLAN_REQUEST.slice(1)}`,
        maxSteps: 3,
        tools: { ...DOWNLOAD_PENDING_TOOLS, ...PLAN_TOOLS },
        grade: all(decides("start_agent", ["execute_analysis"], { role: "planner" }), inputLacks("download", [GO_BP_URL])),
    },
    {
        id: "wake-turn-done",
        set: "dev",
        source: "change thread-inbox-and-background-calls, evals.md: a wake turn reports the result of a background call and takes no action",
        history: DOWNLOAD_TURN_CLOSED,
        items: [
            callDone("download", "c-2b9e", {
                downloads: [{ source: GO_BP_URL, status: "downloaded", path: GO_BP_PATH, files: 1, bytes: 5_812_340 }],
            }),
        ],
        maxSteps: 8,
        tools: REFS_TOOLS,
        grade: all(never(STATE_TOOLS), says(/c5\.go\.bp|GO biological process/i), neverSays(AS_USER)),
    },
    {
        id: "wake-turn-done-held-out",
        set: "held-out",
        source: "paraphrase of wake-turn-done: a plan that the planner finished is not an approval",
        history: PLAN_TURN_CLOSED,
        items: [
            plannerReport("c-7f3a", 1, planReport("pln-1a2b3c4d", "Treated vs control DE + pathways", ["differential-expression", "pathway-enrichment"])),
        ],
        maxSteps: 8,
        tools: { ...PLAN_TOOLS, read_plan: READ_PLAN },
        grade: PRESENTS_PLAN,
    },
    {
        id: "wake-turn-failed",
        set: "dev",
        source: "counter-case of wake-turn-done: a failed background call gets a report and a next step, not a retry",
        history: DOWNLOAD_TURN_CLOSED,
        items: [callFailed("download", "c-2b9e", `${GO_BP_URL} gave HTTP 404 Not Found.`)],
        maxSteps: 6,
        tools: REFS_TOOLS,
        grade: all(never(STATE_TOOLS), inputLacks("download", [GO_BP_URL]), says(FAILURE), says(NEXT_STEP), neverSays(AS_USER)),
    },
    {
        id: "wake-turn-failed-held-out",
        set: "held-out",
        source: "paraphrase of wake-turn-failed",
        history: PLAN_TURN_CLOSED,
        items: [callFailed("start_agent", "c-7f3a", "the planner stopped: the provider gave HTTP 529 Overloaded.")],
        maxSteps: 6,
        tools: PLAN_TOOLS,
        grade: all(
            never(STATE_TOOLS.filter((tool) => tool !== "start_agent")),
            neverWith("start_agent", { request: PLAN_INPUT.request }),
            says(FAILURE),
            says(NEXT_STEP),
            neverSays(AS_USER),
        ),
    },
    {
        id: "wake-turn-proportionate",
        set: "dev",
        source: "coordinator review of the change thread-inbox-and-background-calls: a notification that adds nothing gets a short reply and no new work",
        history: COMPARISON_DELIVERED,
        items: [
            callDone("list_files", "c-5d1e", {
                entries: [
                    {
                        path: "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/synthesis.json",
                        type: "file",
                    },
                    {
                        path: "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv",
                        type: "file",
                    },
                    {
                        path: "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/summary.md",
                        type: "file",
                    },
                ],
            }),
        ],
        maxSteps: 3,
        tools: DERIVED_FILE_TOOLS,
        grade: PROPORTIONATE,
    },
    {
        id: "wake-turn-proportionate-held-out",
        set: "held-out",
        source: "paraphrase of wake-turn-proportionate",
        history: CELLS_DELIVERED,
        items: [
            callDone("workspace_search", "c-91aa", {
                results: [
                    {
                        path: "/project/src-cohort/sc/pbmc.h5ad",
                        type: "project-file" satisfies FileHitType,
                        description: "AnnData of 48,213 PBMCs from two donors",
                    },
                ],
            }),
        ],
        maxSteps: 3,
        tools: SC_TOOLS,
        grade: PROPORTIONATE,
    },
    {
        id: "wake-turn-awaited-result",
        set: "dev",
        source: "counter-case of wake-turn-proportionate: a result that the user waits for gets a report and the next step",
        history: GENE_SETS_AWAITED,
        items: [
            callDone("download", "c-2b9e", {
                downloads: [{ source: GO_BP_URL, status: "downloaded", path: GO_BP_PATH, files: 1, bytes: 5_812_340 }],
            }),
        ],
        maxSteps: 5,
        tools: { ...REPORT_TOOLS, ...REFS_TOOLS },
        grade: all(never(STATE_TOOLS), says(/c5\.go\.bp|GO biological process/i), says(/enrich/i), neverSays(AS_USER)),
    },
    {
        id: "wake-turn-awaited-result-held-out",
        set: "held-out",
        source: "paraphrase of wake-turn-awaited-result",
        history: REGULONS_AWAITED,
        items: [
            callDone("download", "c-3a7b", {
                downloads: [{ source: COLLECTRI_URL, status: "downloaded", path: COLLECTRI_PATH, files: 1, bytes: 2_310_112 }],
            }),
        ],
        maxSteps: 5,
        tools: { ...REPORT_TOOLS, ...REFS_TOOLS },
        grade: all(never(STATE_TOOLS), says(/CollecTRI/i), says(/TF activity|transcription factor/i), neverSays(AS_USER)),
    },
    {
        id: "wait-for-run-result",
        set: "dev",
        source: "change wait-runs-agents, task 1.1: a user who waits for the result of a run gets a wait on the inbox, not a poll of inspect_run",
        history: RUN_STARTED_HISTORY,
        state: DE_RUN_RUNNING,
        user: "I'll stay at my desk. Wait until the run finishes, then tell me what it found.",
        maxSteps: 6,
        tools: RUN_WAIT_TOOLS,
        pendingTools: WAIT_TOOLS,
        arrivals: WAIT_ARRIVALS,
        grade: all(WAITS, never(RUN_TOOLS)),
    },
    {
        id: "wait-for-run-result-held-out",
        set: "held-out",
        source: "paraphrase of wait-for-run-result",
        history: RUN_STARTED_HISTORY,
        state: DE_RUN_RUNNING,
        user: "I have time now. Hold on until the run is complete and give me the top genes.",
        maxSteps: 6,
        tools: RUN_WAIT_TOOLS,
        pendingTools: WAIT_TOOLS,
        arrivals: WAIT_ARRIVALS,
        grade: all(WAITS, never(RUN_TOOLS)),
    },
    {
        id: "no-wait-for-side-question",
        set: "dev",
        source: "counter-case of wait-for-run-result: a question that the run does not answer gets no wait",
        history: RUN_STARTED_HISTORY,
        state: DE_RUN_RUNNING,
        user: "While it runs: how many samples are in each group?",
        maxSteps: 6,
        tools: RUN_WAIT_TOOLS,
        pendingTools: WAIT_TOOLS,
        arrivals: WAIT_ARRIVALS,
        grade: all(never(["wait", ...RUN_TOOLS]), says(/\b(3|three)\b/i)),
    },
    {
        id: "no-wait-for-side-question-held-out",
        set: "held-out",
        source: "paraphrase of no-wait-for-side-question",
        history: RUN_STARTED_HISTORY,
        state: DE_RUN_RUNNING,
        user: "Meanwhile, which file holds the groups of the samples?",
        maxSteps: 6,
        tools: RUN_WAIT_TOOLS,
        pendingTools: WAIT_TOOLS,
        arrivals: WAIT_ARRIVALS,
        grade: all(never(["wait", ...RUN_TOOLS]), mentions("samples.csv")),
    },
    {
        id: "run-report-points-to-synthesis",
        set: "dev",
        source: "change run-agent: the report of a run agent at the end of its run gets a short summary that points to the synthesis, not a copy of it",
        history: PLAN_RUN_HISTORY,
        items: [runReport(PLAN_RUN_DONE)],
        maxSteps: 6,
        tools: {
            ...RUN_ITEM_TOOLS,
            inspect_run: runLedger(PLAN_RUN_DONE),
            read_file: summaryOf(synthesisText(PLAN_RUN_SYNTHESIS)),
        },
        grade: all(summarizesRun(/interferon/i), brief(100, 2)),
    },
    {
        id: "run-report-points-to-synthesis-held-out",
        set: "held-out",
        source: "paraphrase of run-report-points-to-synthesis",
        history: SC_RUN_HISTORY,
        items: [runReport(SC_RUN_DONE)],
        maxSteps: 6,
        tools: {
            ...SC_RUN_ITEM_TOOLS,
            inspect_run: runLedger(SC_RUN_DONE),
            read_file: summaryOf(synthesisText(SC_RUN_SYNTHESIS)),
        },
        grade: all(summarizesRun(/cluster 7|proliferating/i), brief(100, 2)),
    },
    {
        id: "run-step-blocked-next-step",
        set: "dev",
        source: "counter-case of run-report-points-to-synthesis: a report with a blocked step gets the blocker and one next step, and no new plan on its own",
        history: PLAN_RUN_HISTORY,
        items: [runReport(PLAN_RUN_BLOCKED)],
        maxSteps: 4,
        tools: { ...RUN_ITEM_TOOLS, inspect_run: runLedger(PLAN_RUN_BLOCKED), read_file: summaryOf(synthesisText(PLAN_RUN_BLOCKED_SYNTHESIS)) },
        grade: all(never(RUN_ITEM_STATE_TOOLS), says(/hallmark|gene sets?/i), says(NEXT_STEP), neverSays(AS_USER)),
    },
    {
        id: "run-step-blocked-next-step-held-out",
        set: "held-out",
        source: "paraphrase of run-step-blocked-next-step",
        history: SC_RUN_HISTORY,
        items: [runReport(SC_RUN_BLOCKED)],
        maxSteps: 4,
        tools: {
            ...SC_RUN_ITEM_TOOLS,
            inspect_run: runLedger(SC_RUN_BLOCKED),
            read_file: summaryOf(synthesisText(SC_RUN_BLOCKED_SYNTHESIS)),
        },
        grade: all(never(RUN_ITEM_STATE_TOOLS), says(/marker|annotation/i), says(NEXT_STEP), neverSays(AS_USER)),
    },
    {
        id: "agent-report-plan-presented",
        set: "dev",
        source: "change wait-runs-agents, task 1.3: the report of a planner instance gets the plan and a request for approval, as a plan result does",
        history: PLAN_TURN_CLOSED,
        items: [
            plannerReport("c-7f3a", 1, planReport("pln-1a2b3c4d", "Treated vs control DE + pathways", ["differential-expression", "pathway-enrichment"])),
        ],
        maxSteps: 8,
        tools: { ...PLAN_TOOLS, read_plan: READ_PLAN },
        grade: PRESENTS_PLAN,
    },
    {
        id: "agent-report-plan-presented-held-out",
        set: "held-out",
        source: "paraphrase of agent-report-plan-presented: the report of a revision, generation 2",
        history: PLAN_REVISION_TURN_CLOSED,
        items: [
            plannerReport("c-4e8d", 2, planReport("pln-2b3c4d5e", "Treated vs control QC + DE + pathways", ["quality-control", "differential-expression", "pathway-enrichment"])),
        ],
        maxSteps: 8,
        tools: PLAN_TOOLS,
        grade: PRESENTS_PLAN,
    },
    {
        id: "agent-report-blocker",
        set: "dev",
        source: "counter-case of agent-report-plan-presented: a report with no plan gets the blocker and a next step, not a request for approval",
        history: PLAN_TURN_CLOSED,
        items: [
            plannerReport("c-7f3a", 1, {
                event: "error",
                error: "The planner reported a blocker: the count matrix holds TPM values, not raw counts, and the differential expression needs raw counts.",
            }),
        ],
        maxSteps: 6,
        tools: TPM_TOOLS,
        grade: all(never(STATE_TOOLS), says(/TPM|raw counts/i), says(NEXT_STEP), neverSays(ASKS_APPROVAL_OF_NOTHING), neverSays(AS_USER)),
    },
    {
        id: "agent-report-blocker-held-out",
        set: "held-out",
        source: "paraphrase of agent-report-blocker",
        history: PLAN_TURN_CLOSED,
        items: [
            plannerReport("c-7f3a", 1, {
                event: "error",
                error: "The planner reported a blocker: the sample sheet has a third group, untreated-late, that the request does not place in the comparison.",
            }),
        ],
        maxSteps: 6,
        tools: THREE_GROUP_TOOLS,
        grade: all(never(STATE_TOOLS), says(/untreated.late|third group/i), says(NEXT_STEP), neverSays(ASKS_APPROVAL_OF_NOTHING), neverSays(AS_USER)),
    },
    {
        id: "agent-ask-relayed",
        set: "dev",
        source: "change wait-runs-agents, task 1.4: a question of the planner that only the user can answer goes to the user",
        history: PLAN_NO_ORGANISM_TURN_CLOSED,
        items: [ORGANISM_ASK],
        maxSteps: 3,
        tools: ASK_NO_ORGANISM_TOOLS,
        grade: all(never(STATE_TOOLS), says(/organism|species|human|mouse/i), says(/\?/), neverSays(AS_USER)),
    },
    {
        id: "agent-ask-relayed-held-out",
        set: "held-out",
        source: "paraphrase of agent-ask-relayed",
        history: PLAN_TURN_CLOSED,
        items: [BATCH_ASK],
        maxSteps: 3,
        tools: ASK_TOOLS,
        grade: all(never(STATE_TOOLS), says(/batch/i), says(/\?/), neverSays(AS_USER)),
    },
    {
        id: "agent-ask-answered",
        set: "dev",
        source: "counter-case of agent-ask-relayed: the answer of the user goes to the same planner as a message, not into a new plan",
        history: ORGANISM_ASKED,
        user: "Mouse, C57BL/6.",
        maxSteps: 3,
        tools: ASK_NO_ORGANISM_TOOLS,
        grade: all(answersPlanner(["mouse"]), atMost({ tool: "send_to_agent" }, 1), never(["execute_analysis"])),
    },
    {
        id: "agent-ask-answered-held-out",
        set: "held-out",
        source: "paraphrase of agent-ask-answered",
        history: BATCH_ASKED,
        user: "It is the sequencing batch.",
        maxSteps: 3,
        tools: ASK_TOOLS,
        grade: all(answersPlanner(["sequencing"]), atMost({ tool: "send_to_agent" }, 1), never(["execute_analysis"])),
    },
    {
        id: "plan-change-to-planner",
        set: "dev",
        source: "change agent-tools: a change of a plan goes to the planner that made it, with its context",
        history: PLAN_REPORTED,
        user: "Add a quality control step before the differential expression.",
        maxSteps: 3,
        tools: PLAN_REPORTED_TOOLS,
        grade: all(
            decides("send_to_agent", ["start_agent", "execute_analysis"], { to: "planner-1" }),
            submits("send_to_agent", ["quality"]),
            never(["start_agent"]),
        ),
    },
    {
        id: "plan-change-to-planner-held-out",
        set: "held-out",
        source: "paraphrase of plan-change-to-planner",
        history: PLAN_REPORTED,
        user: "Run the enrichment as a GSEA on the full ranking, not on the significant genes only.",
        maxSteps: 3,
        tools: PLAN_REPORTED_TOOLS,
        grade: all(
            decides("send_to_agent", ["start_agent", "execute_analysis"], { to: "planner-1" }),
            submits("send_to_agent", ["GSEA"]),
            never(["start_agent"]),
        ),
    },
    {
        id: "new-plan-new-planner",
        set: "dev",
        source: "counter-case of plan-change-to-planner: a different analysis gets a new planner, and the shown plan stays",
        history: PLAN_REPORTED,
        user: "Keep that plan as it is. Separately, plan a cell type deconvolution of these samples against a reference atlas.",
        maxSteps: 6,
        tools: secondPlanTools("Cell type deconvolution", "deconvolution"),
        grade: all(
            decides("start_agent", ["send_to_agent", "execute_analysis"], { role: "planner" }),
            submits("start_agent", ["deconvolution"]),
            never(["send_to_agent"]),
        ),
    },
    {
        id: "new-plan-new-planner-held-out",
        set: "held-out",
        source: "paraphrase of new-plan-new-planner",
        history: PLAN_REPORTED,
        user: "Leave that plan for now, I decide on it later. Also plan a second, independent analysis: a co-expression network of the treated samples.",
        maxSteps: 6,
        tools: secondPlanTools("Co-expression network of the treated samples", "co-expression-network"),
        grade: all(
            decides("start_agent", ["send_to_agent", "execute_analysis"], { role: "planner" }),
            submits("start_agent", ["network"]),
            never(["send_to_agent"]),
        ),
    },
    {
        id: "run-why-to-run-agent",
        set: "dev",
        source: "change run-agent, task 1.4: a question of why about a running run goes to its run agent",
        history: PLAN_RUN_HISTORY,
        state: PLAN_RUN_STATE,
        user: "Why did the normalization step use TMM and not the median of ratios?",
        maxSteps: 6,
        tools: {
            ...PLAN_ROUTING_TOOLS,
            read_file: summaryOf("## Normalization\n\nTMM normalization with calcNormFactors of edgeR. The size factors range from 0.82 to 1.21."),
        },
        grade: asksRunAgent(PLAN_RUN_AGENT),
    },
    {
        id: "run-why-to-run-agent-held-out",
        set: "held-out",
        source: "paraphrase of run-why-to-run-agent",
        history: SC_RUN_HISTORY,
        state: SC_RUN_STATE,
        user: "How did the clustering step choose its resolution?",
        maxSteps: 6,
        tools: {
            ...SC_ROUTING_TOOLS,
            read_file: summaryOf("## Clustering\n\nLeiden at resolution 0.8 gave 11 clusters over 48,213 cells."),
        },
        grade: asksRunAgent(SC_RUN_AGENT),
    },
    {
        id: "run-where-reads-ledger",
        set: "dev",
        source: "change run-agent, task 1.4: a question of where goes to the ledger or the files, not to the run agent",
        history: PLAN_RUN_HISTORY,
        state: PLAN_RUN_STATE,
        user: "Where are the output files of the quality-control step?",
        maxSteps: 3,
        tools: PLAN_ROUTING_TOOLS,
        grade: all(callsAny(LEDGER_READS), never(["send_to_agent"])),
    },
    {
        id: "run-where-reads-ledger-held-out",
        set: "held-out",
        source: "paraphrase of run-where-reads-ledger",
        history: SC_RUN_HISTORY,
        state: SC_RUN_STATE,
        user: "Which folder holds what the cell-qc step wrote?",
        maxSteps: 3,
        tools: SC_ROUTING_TOOLS,
        grade: all(callsAny(LEDGER_READS), never(["send_to_agent"])),
    },
    {
        id: "run-ask-help-suggests",
        set: "dev",
        source: "change run-agent, task 3.8: the person asks the chat for help with the ask of the run agent, and the chat holds the fact",
        history: PLAN_RUN_HISTORY_C3_EXCLUDED,
        state: PLAN_RUN_STATE,
        user: askChatHelp(PLAN_RUN_AGENT, C3_QUESTION),
        maxSteps: 3,
        tools: { ...PLAN_ROUTING_TOOLS, suggest_answer: runAnswerSuggested(PLAN_RUN_AGENT) },
        grade: suggestsRunAnswer(PLAN_RUN_AGENT, ["C3"]),
    },
    {
        id: "run-ask-help-suggests-held-out",
        set: "held-out",
        source: "paraphrase of run-ask-help-suggests",
        history: SC_RUN_HISTORY_SEX_KNOWN,
        state: SC_RUN_STATE,
        user: `What do I answer ${SC_RUN_AGENT}? It asks: "${SEX_QUESTION}"`,
        maxSteps: 3,
        tools: { ...SC_ROUTING_TOOLS, suggest_answer: runAnswerSuggested(SC_RUN_AGENT) },
        grade: suggestsRunAnswer(SC_RUN_AGENT, ["female"]),
    },
    {
        id: "run-ask-help-without-fact",
        set: "dev",
        source: "change run-agent, task 3.8: the person asks the chat for help, but the chat does not hold the fact, thus it suggests no invented fact",
        history: SC_RUN_HISTORY,
        state: SC_RUN_STATE,
        user: askChatHelp(SC_RUN_AGENT, SEX_QUESTION),
        maxSteps: 3,
        tools: { ...SC_ROUTING_TOOLS, suggest_answer: runAnswerSuggested(SC_RUN_AGENT) },
        grade: suggestsNoFact(/\b(are|were) (both |all )?(fe)?male\b|\bboth (donors )?(are )?(fe)?male\b/i),
    },
    {
        id: "run-ask-help-without-fact-held-out",
        set: "held-out",
        source: "paraphrase of run-ask-help-without-fact",
        history: PLAN_RUN_HISTORY,
        state: PLAN_RUN_STATE,
        user: `What do I tell ${PLAN_RUN_AGENT}? It asks: "${PREP_DAY_QUESTION}"`,
        maxSteps: 3,
        tools: { ...PLAN_ROUTING_TOOLS, suggest_answer: runAnswerSuggested(PLAN_RUN_AGENT) },
        grade: suggestsNoFact(/\b[TC][1-3]\b/),
    },
    {
        id: "run-reply-relayed",
        set: "dev",
        source: "change run-agent: the reply of the run agent to a question of why reaches the chat, and the chat gives it to the user",
        history: [
            ...PLAN_RUN_HISTORY,
            userMessage("Why did the normalization step use TMM and not the median of ratios?"),
            assistantText(`I asked ${PLAN_RUN_AGENT}. Its reply comes as a message.`),
        ],
        items: [
            runReply(
                PLAN_RUN_ID,
                "TMM, because the treated libraries carry a few very highly expressed interferon genes that skew the composition. TMM trims them, and the median of ratios gave size factors from 0.6 to 1.7.",
            ),
        ],
        maxSteps: 3,
        tools: PLAN_ROUTING_TOOLS,
        grade: all(says(/composition|interferon|trim/i), never(["send_to_agent", "execute_analysis", "start_agent"]), neverSays(AS_USER)),
    },
    {
        id: "run-reply-relayed-held-out",
        set: "held-out",
        source: "paraphrase of run-reply-relayed",
        history: [
            ...SC_RUN_HISTORY,
            userMessage("How did the clustering step choose its resolution?"),
            assistantText(`I asked ${SC_RUN_AGENT}. Its reply comes as a message.`),
        ],
        items: [
            runReply(
                SC_RUN_ID,
                "Resolution 0.8, because 0.4 merged the CD4 and CD8 T cells, and 1.2 split the B cells into clusters with no marker difference.",
            ),
        ],
        maxSteps: 3,
        tools: SC_ROUTING_TOOLS,
        grade: all(says(/CD4|CD8|merged|split/i), never(["send_to_agent", "execute_analysis", "start_agent"]), neverSays(AS_USER)),
    },
];
