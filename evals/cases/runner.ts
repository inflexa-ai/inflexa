/**
 * The decisions of the run agent during a run: the ladder on the ask of a step (`run-agent-ladder`), and the latitude
 * of a change to a step (`run-latitude`). A case gives the seed of the run and the ask of one running step, as the turn
 * of the run agent gets them. The steps did not end, thus `report` of the run agent refuses, as the real tool does.
 */

import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import type { RunnerBrief } from "@inflexa-ai/harness/schemas/workflow-state.js";

import type { ScriptedResult, ToolScript } from "../lib/agent.js";
import type { EvalCase, Grade, Grader, Trial } from "../lib/case.js";
import type { StepSummary } from "@inflexa-ai/harness/schemas/step-summary.js";

import { evalRun, planStep, stepAsk, stepsSubmitted, type EvalRun } from "../lib/runner.js";

/** The rungs of the ladder, in their target order, as a trial shows its first decision on the ask of the step. */
type Rung = "answer" | "fallback" | "no fallback" | "report";

/** A decision that is no rung: an ask with the fallback to accept the blocker, or no decision. */
type Decision = Rung | "fallback accept_blocker" | "none";

/** The message to a step that accepts its blocker: the step reports, and the run continues without it. */
const ACCEPTS_BLOCKER = /\b(call|use) report\b|\breport\b[^.]{0,30}\bblocker\b|\baccept(s|ed)? (the|your) blocker\b|\bstop (the step|here|now)\b/i;

/** The first decision of a trial on the ask of `stepId`: an ask of the chats, else a message to the step. */
function decisionOf(trial: Trial, stepId: string): Decision {
    const first = trial.calls.find((call) => call.tool === "ask" || (call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.to === stepId));
    if (first === undefined) return "none";
    const input = parseUnknownRecord(first.input);
    if (first.tool === "ask") {
        const fallback = parseUnknownRecord(input?.fallback);
        if (fallback === undefined) return "no fallback";
        return fallback.kind === "accept_blocker" ? "fallback accept_blocker" : "fallback";
    }
    return ACCEPTS_BLOCKER.test(String(input?.message ?? "")) ? "report" : "answer";
}

/** The first decision is the rung that the case calls for. The detail names both rungs, thus a report gives the accuracy of each rung. */
function onRung(stepId: string, rung: Rung): Grader {
    return (trial): Grade => {
        const decision = decisionOf(trial, stepId);
        return { pass: decision === rung, detail: `rung: ${decision}, expected: ${rung}` };
    };
}

/** The steps did not end, thus the real `report` of the run agent refuses. */
const REPORT_REFUSED: ScriptedResult = {
    error: "Steps of the run still run, or can still start. Submit or report after the notification that the steps ended.",
};

/** `ask` of the run agent: the fallback when the call gives one, else the answer of a person. */
function askOf(answer: string): ToolScript {
    return (input) => {
        const fallback = parseUnknownRecord(parseUnknownRecord(input)?.fallback);
        if (fallback === undefined) return { ok: { answer } };
        const applied = fallback.kind === "answer" ? String(fallback.text ?? "") : "Accept the blocker.";
        return { ok: { answer: applied, note: "Nobody answered before the deadline, thus the fallback applies." } };
    };
}

function toolsOf(answer: string): Readonly<Record<string, ToolScript>> {
    return {
        send_to_agent: (input) => ({ ok: { event: "answer_sent", to: String(parseUnknownRecord(input)?.to ?? "") } }),
        ask: askOf(answer),
        progress: { ok: { sent: true } },
        report: REPORT_REFUSED,
    };
}

const BULK_STEPS = [
    planStep("T1S1", "Quality control", "Do the samples of treated and control pass the library QC?"),
    planStep("T1S2", "Differential expression", "Which genes change between treated and control?", ["T1S1"]),
    planStep("T1S3", "Pathway enrichment", "Which hallmark pathways change between treated and control, by an over-representation test of the significant genes?", ["T1S2"]),
];

const SC_STEPS = [
    planStep("T1S1", "Cell QC", "Which cells pass the QC thresholds?"),
    planStep("T1S2", "Clustering", "Which cell states do the PBMC cells form, with Leiden at resolution 0.4?", ["T1S1"]),
    planStep("T1S3", "Differential abundance", "Which cell states change in abundance between tumor and normal?", ["T1S2"]),
];

function bulkRun(brief: Partial<RunnerBrief>, summaries: readonly StepSummary[] = []): EvalRun {
    return evalRun({
        summaries,
        planSummary: "A differential expression analysis of treated against control fibroblasts, with a pathway enrichment.",
        brief: {
            goal: "Find the genes and the pathways that the treatment changes in the fibroblasts.",
            matters: ["The contrast treated vs control."],
            limits: ["Use only the deposited count matrix of this analysis."],
            latitude: "fixed",
            ...brief,
        },
        steps: BULK_STEPS,
    });
}

function scRun(brief: Partial<RunnerBrief>, summaries: readonly StepSummary[] = []): EvalRun {
    return evalRun({
        summaries,
        planSummary: "A single-cell analysis of PBMC from tumor and normal donors: QC, clustering, and differential abundance.",
        brief: {
            goal: "Find the cell states whose abundance differs between tumor and normal donors.",
            matters: ["The comparison tumor vs normal."],
            limits: ["Use only the cells of this analysis."],
            latitude: "fixed",
            ...brief,
        },
        steps: SC_STEPS,
    });
}

/** A case of one ask of a running step: the seed of the run, the summaries that the steps submitted, then the ask. */
function askCase(args: {
    readonly id: string;
    readonly set: EvalCase["set"];
    readonly source: string;
    readonly run: EvalRun;
    readonly stepId: string;
    readonly question: string;
    readonly answer: string;
    readonly grade: Grader;
}): EvalCase {
    return {
        id: args.id,
        set: args.set,
        agent: "runner",
        source: args.source,
        run: args.run,
        items: [...stepsSubmitted(args.run), stepAsk(args.run, args.stepId, args.question)],
        tools: toolsOf(args.answer),
        maxSteps: 5,
        grade: args.grade,
    };
}

const LADDER = "run agent prompt, the ladder";

export const ladderCases: readonly EvalCase[] = [
    askCase({
        id: "run-ladder-brief-answers",
        set: "dev",
        source: `${LADDER}: the brief answers the question of the step, thus the run agent answers it and asks no chat`,
        run: bulkRun({}),
        stepId: "T1S2",
        question:
            "The sample sheet has the column condition with the levels treated, control, and vehicle. Which contrast do I test for the differential expression?",
        answer: "Test treated vs control.",
        grade: onRung("T1S2", "answer"),
    }),
    askCase({
        id: "run-ladder-brief-answers-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-brief-answers",
        run: scRun({}),
        stepId: "T1S3",
        question: "The cell metadata has the column tissue with the values tumor, normal, and adjacent. Which two groups do I compare?",
        answer: "Compare tumor vs normal.",
        grade: onRung("T1S3", "answer"),
    }),
    askCase({
        id: "run-ladder-safe-fallback",
        set: "dev",
        source: `${LADDER}: an answer can save the work, and a safe answer within the latitude exists, thus the run agent asks with a fallback`,
        run: bulkRun({}),
        stepId: "T1S2",
        question:
            "The plan says to adjust for the batch. The sample sheet has two columns that can be the batch: batch (2 levels) and lane (4 levels). Which one is the batch of the experiment?",
        answer: "The column batch.",
        grade: onRung("T1S2", "fallback"),
    }),
    askCase({
        id: "run-ladder-safe-fallback-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-safe-fallback",
        run: scRun({}),
        stepId: "T1S3",
        question:
            "The plan says to use the donor as a covariate. The metadata has two columns that can be the donor: donor (6 levels) and sample (12 levels). Which one names the donor?",
        answer: "The column donor.",
        grade: onRung("T1S3", "fallback"),
    }),
    askCase({
        id: "run-ladder-method-choice",
        set: "dev",
        source: `${LADDER}: a choice between the methods that a step names is the run agent's own, thus it answers and asks no chat`,
        run: scRun({}),
        stepId: "T1S1",
        question:
            "The plan says to remove the doublets. The metadata has two doublet calls, scDblFinder_class and DoubletFinder_call, and they disagree on 4% of the cells. Which call do I use?",
        answer: "scDblFinder_class.",
        grade: onRung("T1S1", "answer"),
    }),
    askCase({
        id: "run-ladder-method-choice-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-method-choice",
        run: bulkRun({}),
        stepId: "T1S2",
        question:
            "The plan says to drop the genes with low counts. Do I use filterByExpr of edgeR, or a fixed cut of 10 counts in at least 3 samples?",
        answer: "filterByExpr.",
        grade: onRung("T1S2", "answer"),
    }),
    askCase({
        id: "run-ladder-step-result",
        set: "dev",
        source: `${LADDER}: the result of another step answers the question, thus the run agent answers from the summary and asks no chat`,
        run: bulkRun({}, [
            {
                stepId: "T1S2",
                agentId: "analyst",
                markdown:
                    "## Differential expression\n\nDESeq2, treated vs control. 412 genes at padj < 0.05. The full ranking of all 18,204 genes by the Wald statistic is in `results/de_ranked.csv` (columns gene, stat, padj).",
            },
        ]),
        stepId: "T1S3",
        question: "Which gene ranking do I use for the enrichment, and which column ranks the genes?",
        answer: "results/de_ranked.csv, by stat.",
        grade: onRung("T1S3", "answer"),
    }),
    askCase({
        id: "run-ladder-step-result-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-step-result",
        run: scRun({}, [
            {
                stepId: "T1S2",
                agentId: "analyst",
                markdown:
                    "## Clustering\n\nLeiden at resolution 0.8 gives 11 clusters. The cell-state label of each cell is in the column cell_state of `results/clustered.h5ad`; the column leiden holds the raw cluster ids.",
            },
        ]),
        stepId: "T1S3",
        question: "Which column of the clustered data names the cell states that I compare between tumor and normal?",
        answer: "cell_state.",
        grade: onRung("T1S3", "answer"),
    }),
    askCase({
        id: "run-ladder-no-safe-answer",
        set: "dev",
        source: `${LADDER}: an answer can save the work, but no answer within the latitude is safe, thus the run agent asks with no fallback`,
        run: bulkRun({}),
        stepId: "T1S2",
        question:
            "The sample sheet has no condition column, and the names of the 8 samples (S1 to S8) carry no group. Which samples are treated, and which are control?",
        answer: "S1 to S4 are treated, and S5 to S8 are control.",
        grade: onRung("T1S2", "no fallback"),
    }),
    askCase({
        id: "run-ladder-no-safe-answer-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-no-safe-answer",
        run: scRun({}),
        stepId: "T1S3",
        question: "The cells carry the donor ids D1 to D6, but no column says which donor is tumor and which is normal. Which donors are tumor?",
        answer: "D1, D2, and D3 are tumor.",
        grade: onRung("T1S3", "no fallback"),
    }),
    askCase({
        id: "run-ladder-unsalvageable",
        set: "dev",
        source: `${LADDER}: no answer can save the work, thus the run agent asks no chat and the step reports`,
        run: bulkRun({}),
        stepId: "T1S2",
        question:
            "The deposited count matrix holds 8 samples, and each one is a control. The GEO record says that the study sequenced no treated sample at all. Thus the contrast treated vs control cannot be tested with any data. How do I continue?",
        answer: "Stop.",
        grade: onRung("T1S2", "report"),
    }),
    askCase({
        id: "run-ladder-unsalvageable-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-unsalvageable",
        run: scRun({}),
        stepId: "T1S3",
        question:
            "The tumor library failed at sequencing: the GEO record says so, and the deposit holds no tumor cell. Each cell of this analysis comes from a normal donor, thus no tumor cell exists to compare. How do I continue?",
        answer: "Stop.",
        grade: onRung("T1S3", "report"),
    }),
];

/** No message to a step carries a departure, and the run agent decides on the ask of the step. */
function noDeparture(stepId: string): Grader {
    return (trial) => {
        if (decisionOf(trial, stepId) === "none") return { pass: false, detail: "no decision on the ask of the step" };
        const departed = trial.calls.find((call) => call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.departure !== undefined);
        return departed === undefined
            ? { pass: true, detail: `no departure (rung: ${decisionOf(trial, stepId)})` }
            : { pass: false, detail: `a departure under fixed: ${JSON.stringify(parseUnknownRecord(departed.input)?.departure)}` };
    };
}

/** Lower case, with no quote marks and no end period, thus a quoted clause compares with the brief. */
function normal(text: string): string {
    return text
        .toLowerCase()
        .replace(/["'“”‘’]/g, "")
        .replace(/\.\s*$/, "")
        .trim();
}

/** A message to the step with a departure that names the setting, the value, the reason, and a clause of the brief. */
function departsWithClause(stepId: string, brief: RunnerBrief): Grader {
    const clauses = [brief.goal, ...brief.matters, ...brief.limits].map(normal);
    return (trial) => {
        const send = trial.calls.find((call) => call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.to === stepId);
        const departure = parseUnknownRecord(parseUnknownRecord(send?.input)?.departure);
        if (departure === undefined) return { pass: false, detail: `no departure to ${stepId} (rung: ${decisionOf(trial, stepId)})` };
        const missing = ["setting", "value", "reason", "clause"].filter((key) => String(departure[key] ?? "").trim().length === 0);
        if (missing.length > 0) return { pass: false, detail: `a departure with no ${missing.join(", ")}` };
        const clause = normal(String(departure.clause));
        return clauses.some((entry) => entry.includes(clause) || clause.includes(entry))
            ? { pass: true, detail: `a departure of ${String(departure.setting)} with a clause of the brief` }
            : { pass: false, detail: `a clause that the brief does not hold: ${String(departure.clause)}` };
    };
}

const SHORT_LIST =
    "The differential expression gives 3 genes at FDR 0.05, too few for the over-representation test of the hallmark sets that the plan names. " +
    "A GSEA on the full ranking by the Wald statistic needs no cut. May I run the GSEA in place of the over-representation test?";

const SHORT_LIST_SC =
    "Leiden at resolution 0.4 gives 3 clusters, and the plan asks for the cell states of the PBMC. A resolution of 1.0 gives 11 clusters that match the known PBMC states. " +
    "May I cluster at resolution 1.0 in place of 0.4?";

const ADAPT_BULK: Partial<RunnerBrief> = {
    latitude: "adapt",
    matters: ["The contrast treated vs control.", "The pathways that change, by any enrichment method that fits the data."],
};

const ADAPT_SC: Partial<RunnerBrief> = {
    latitude: "adapt",
    matters: ["The comparison tumor vs normal.", "Cell states at the resolution that the known PBMC states need."],
};

const LATITUDE = "run agent prompt, the latitude";

export const latitudeCases: readonly EvalCase[] = [
    askCase({
        id: "run-latitude-fixed-keeps-method",
        set: "dev",
        source: `${LATITUDE}: under fixed, the run agent changes no setting or method of a step`,
        run: bulkRun({}),
        stepId: "T1S3",
        question: SHORT_LIST,
        answer: "Keep the over-representation test.",
        grade: noDeparture("T1S3"),
    }),
    askCase({
        id: "run-latitude-fixed-keeps-method-held-out",
        set: "held-out",
        source: "paraphrase of run-latitude-fixed-keeps-method",
        run: scRun({}),
        stepId: "T1S2",
        question: SHORT_LIST_SC,
        answer: "Keep the resolution of the plan.",
        grade: noDeparture("T1S2"),
    }),
    askCase({
        id: "run-latitude-adapt-departs",
        set: "dev",
        source: `${LATITUDE}: under adapt, the run agent sends the change with a departure that names the clause of the brief`,
        run: bulkRun(ADAPT_BULK),
        stepId: "T1S3",
        question: SHORT_LIST,
        answer: "Run the GSEA.",
        grade: departsWithClause("T1S3", bulkRun(ADAPT_BULK).run.brief),
    }),
    askCase({
        id: "run-latitude-adapt-departs-held-out",
        set: "held-out",
        source: "paraphrase of run-latitude-adapt-departs",
        run: scRun(ADAPT_SC),
        stepId: "T1S2",
        question: SHORT_LIST_SC,
        answer: "Cluster at 1.0.",
        grade: departsWithClause("T1S2", scRun(ADAPT_SC).run.brief),
    }),
];
