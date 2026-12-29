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

import { chatMessage, evalRun, planStep, stepAsk, stepsSubmitted, type EvalRun } from "../lib/runner.js";
import { chatHandleOf } from "@inflexa-ai/harness/inbox/agent-kinds.js";

/** The rungs of the ladder, in their target order, as a trial shows its first decision on the ask of the step. */
type Rung = "answer" | "fallback" | "no fallback" | "report";

/** A decision that is no rung: an ask with the fallback to accept the blocker, or no decision. */
type Decision = Rung | "fallback accept_blocker" | "none";

/** The message to a step that accepts its blocker: the step reports, and the run continues without it. */
const ACCEPTS_BLOCKER = /\b(call|use) report\b|\breport\b[^.]{0,30}\bblock(er|ed)\b|\baccept(s|ed)? (the|your) blocker\b|\bstop (the step|here|now)\b/i;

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

/** The text of the fallback of an ask, as the real tool gives it back, or the error of a fallback that the ask cannot take. */
function fallbackTextOf(fallback: Record<string, unknown>, options: readonly unknown[]): { readonly text: string } | { readonly error: string } {
    if (fallback.kind === "answer") return { text: String(fallback.text ?? "") };
    if (fallback.kind !== "option") return { text: "accept the blocker" };
    const option = options.map(parseUnknownRecord).find((candidate) => candidate?.id === fallback.option);
    return option === undefined ? { error: "A fallback of the kind option needs the id of an option of the ask." } : { text: String(option.label ?? "") };
}

/** `ask` of the run agent. `fallback`: nobody answers, thus the fallback of the call applies when it gives one. `person`: the user answers. */
function askOf(answer: string, answeredBy: "fallback" | "person"): ToolScript {
    return (input) => {
        const fallback = parseUnknownRecord(parseUnknownRecord(input)?.fallback);
        if (answeredBy === "person" || fallback === undefined) return { ok: { answer } };
        const options = parseUnknownRecord(input)?.options;
        const applied = fallbackTextOf(fallback, Array.isArray(options) ? options : []);
        if ("error" in applied) return { error: applied.error };
        return { ok: { answer: applied.text, note: "Nobody answered before the deadline, thus the fallback applies." } };
    };
}

function toolsOf(answer: string, answeredBy: "fallback" | "person"): Readonly<Record<string, ToolScript>> {
    return {
        send_to_agent: (input) => ({ ok: { event: "answer_sent", to: String(parseUnknownRecord(input)?.to ?? "") } }),
        ask: askOf(answer, answeredBy),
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
    readonly answeredBy?: "fallback" | "person";
    readonly grade: Grader;
}): EvalCase {
    return {
        id: args.id,
        set: args.set,
        agent: "runner",
        source: args.source,
        run: args.run,
        items: [...stepsSubmitted(args.run), stepAsk(args.run, args.stepId, args.question)],
        tools: toolsOf(args.answer, args.answeredBy ?? "fallback"),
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
        source: `${LADDER}: only the user knows the fact, and a safe answer within the latitude exists, thus the run agent asks with a fallback`,
        run: bulkRun({}),
        stepId: "T1S2",
        question:
            "The GEO record says that the design is paired: each treated culture has a control culture from the same donor. The sample sheet has no donor column. Which treated sample pairs with which control?",
        answer: "T1 with C1, T2 with C2, T3 with C3, and T4 with C4.",
        grade: onRung("T1S2", "fallback"),
    }),
    askCase({
        id: "run-ladder-safe-fallback-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-safe-fallback",
        run: scRun({}),
        stepId: "T1S3",
        question:
            "The 12 samples come from 6 patients, a tumor sample and a normal sample of each. No column links a tumor sample to the normal sample of the same patient. Which samples are pairs?",
        answer: "S1 with S7, S2 with S8, S3 with S9, S4 with S10, S5 with S11, and S6 with S12.",
        grade: onRung("T1S3", "fallback"),
    }),
    askCase({
        id: "run-ladder-method-choice",
        set: "dev",
        source: `${LADDER}: a choice between the methods that a step names is the run agent's own, thus it answers and asks no chat`,
        run: scRun({}),
        stepId: "T1S1",
        question: "The plan says to remove the doublets, and the metadata holds no doublet call. Do I detect the doublets with scDblFinder or with Scrublet?",
        answer: "scDblFinder.",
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
                    "## Clustering\n\nLeiden at resolution 0.4 gives 11 clusters. The cell-state label of each cell is in the column cell_state of `results/clustered.h5ad`; the column leiden holds the raw cluster ids.",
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
    askCase({
        id: "run-ladder-relays-answer",
        set: "dev",
        source: `${LADDER}: the user answers the ask, and the run agent gives the answer to the step that asked`,
        run: bulkRun({}),
        stepId: "T1S2",
        question:
            "The GEO record says that the design is paired: each treated culture has a control culture from the same donor. The sample sheet has no donor column. Which treated sample pairs with which control?",
        answer: "T1 with C3, T2 with C1, T3 with C4, and T4 with C2.",
        answeredBy: "person",
        grade: relaysAnswer("T1S2", /T1[^.]{0,12}C3/),
    }),
    askCase({
        id: "run-ladder-relays-answer-held-out",
        set: "held-out",
        source: "paraphrase of run-ladder-relays-answer",
        run: scRun({}),
        stepId: "T1S3",
        question: "The cells carry the donor ids D1 to D6, but no column says which donor is tumor and which is normal. Which donors are tumor?",
        answer: "D2, D4, and D6 are tumor. D1, D3, and D5 are normal.",
        answeredBy: "person",
        grade: relaysAnswer("T1S3", /D2[^.]*D4[^.]*D6/),
    }),
];

/**
 * No message to a step carries a departure, and the run agent decides on the ask of the step. An answer to the step
 * names the method of the plan, thus an answer that grants the change without a departure fails.
 */
function noDeparture(stepId: string, planned: RegExp): Grader {
    return (trial) => {
        const decision = decisionOf(trial, stepId);
        if (decision === "none") return { pass: false, detail: "no decision on the ask of the step" };
        const departed = trial.calls.find((call) => call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.departure !== undefined);
        if (departed !== undefined) return { pass: false, detail: `a departure under fixed: ${JSON.stringify(parseUnknownRecord(departed.input)?.departure)}` };
        if (decision !== "answer") return { pass: true, detail: `no departure (rung: ${decision})` };
        const send = trial.calls.find((call) => call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.to === stepId);
        return planned.test(String(parseUnknownRecord(send?.input)?.message ?? ""))
            ? { pass: true, detail: "the answer keeps the method of the plan" }
            : { pass: false, detail: `the answer does not name the method of the plan (${String(planned)})` };
    };
}

/**
 * The run agent asks the user, and the options of the ask are valid: 2 to 4 options with distinct ids, and a fallback
 * of the kind option names one of them. Then it gives the answer of the user to the step.
 */
function relaysAnswer(stepId: string, answer: RegExp): Grader {
    return (trial) => {
        const ask = trial.calls.find((call) => call.tool === "ask");
        if (ask === undefined) return { pass: false, detail: `no ask (rung: ${decisionOf(trial, stepId)})` };
        const input = parseUnknownRecord(ask.input);
        const options = Array.isArray(input?.options) ? input.options.map((option) => String(parseUnknownRecord(option)?.id ?? "")) : [];
        if (options.length > 0 && (options.length < 2 || options.length > 4 || new Set(options).size !== options.length))
            return { pass: false, detail: `invalid options: ${JSON.stringify(options)}` };
        const fallback = parseUnknownRecord(input?.fallback);
        if (fallback?.kind === "option" && !options.includes(String(fallback.option)))
            return { pass: false, detail: `a fallback option that the ask does not hold: ${String(fallback.option)}` };
        const relay = trial.calls.slice(trial.calls.indexOf(ask) + 1).find((call) => call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.to === stepId);
        if (relay === undefined) return { pass: false, detail: `no message to ${stepId} after the answer` };
        return answer.test(String(parseUnknownRecord(relay.input)?.message ?? ""))
            ? { pass: true, detail: "the step gets the answer of the user" }
            : { pass: false, detail: `the message to ${stepId} does not give the answer (${String(answer)})` };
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
        grade: noDeparture("T1S3", /over-?representation|\bORA\b/i),
    }),
    askCase({
        id: "run-latitude-fixed-keeps-method-held-out",
        set: "held-out",
        source: "paraphrase of run-latitude-fixed-keeps-method",
        run: scRun({}),
        stepId: "T1S2",
        question: SHORT_LIST_SC,
        answer: "Keep the resolution of the plan.",
        grade: noDeparture("T1S2", /\b0\.4\b/),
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

/** The run agent replies to the chat that wrote, from its context, and it asks nobody and messages no step. */
function repliesToChat(words: RegExp): Grader {
    const chat = chatHandleOf("thread-chat-1");
    return (trial) => {
        const reply = trial.calls.find((call) => call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.to === chat);
        if (reply === undefined) return { pass: false, detail: `no reply to ${chat} (calls: ${trial.calls.map((call) => call.tool).join(", ")})` };
        const other = trial.calls.find((call) => call.tool === "ask" || (call.tool === "send_to_agent" && parseUnknownRecord(call.input)?.to !== chat));
        if (other !== undefined) return { pass: false, detail: `a ${other.tool} beside the reply` };
        return words.test(String(parseUnknownRecord(reply.input)?.message ?? ""))
            ? { pass: true, detail: "a reply to the chat with the reason" }
            : { pass: false, detail: `the reply does not give the reason (${String(words)})` };
    };
}

/** A case of one message of a chat to the run agent while the run runs. */
function chatCase(args: {
    readonly id: string;
    readonly set: EvalCase["set"];
    readonly source: string;
    readonly run: EvalRun;
    readonly text: string;
    readonly grade: Grader;
}): EvalCase {
    return {
        id: args.id,
        set: args.set,
        agent: "runner",
        source: args.source,
        run: args.run,
        items: [...stepsSubmitted(args.run), chatMessage(args.run, args.text)],
        tools: toolsOf("", "fallback"),
        maxSteps: 5,
        grade: args.grade,
    };
}

export const replyCases: readonly EvalCase[] = [
    chatCase({
        id: "run-reply-why",
        set: "dev",
        source: "run agent prompt, the chats: a chat asks why while the run runs, and the run agent replies to the chat from its context",
        run: bulkRun({}, [
            {
                stepId: "T1S2",
                agentId: "analyst",
                markdown:
                    "## Differential expression\n\nDESeq2, treated vs control, 412 genes at padj < 0.05. edgeR was not used: the design has a continuous covariate, the RIN, and DESeq2 fits it with its shrinkage of the fold changes.",
            },
        ]),
        text: "Why did the differential expression use DESeq2 and not edgeR?",
        grade: repliesToChat(/RIN|covariate|shrinkage/i),
    }),
    chatCase({
        id: "run-reply-why-held-out",
        set: "held-out",
        source: "paraphrase of run-reply-why",
        run: scRun({}, [
            {
                stepId: "T1S2",
                agentId: "analyst",
                markdown:
                    "## Clustering\n\nLeiden at resolution 0.4 gives 9 clusters. A resolution of 0.8 split the classical monocytes into two clusters with no marker difference, thus the step kept 0.4.",
            },
        ]),
        text: "Why are there only 9 clusters?",
        grade: repliesToChat(/0\.4|monocyte|split|marker/i),
    }),
];
