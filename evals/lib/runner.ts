/**
 * The run of a run agent case: the run that the seed describes, the step summaries that the steps wrote, and the items
 * of the run, rendered through the kind registry of the harness as the turn of the run agent gets them.
 */

import { composeRunAgentSeed, runAgentHandleOf, type RunAgentRun } from "@inflexa-ai/harness/agents/run-agent.js";
import { EMPTY_ANALYSIS_SO_FAR, type AnalysisSoFar } from "@inflexa-ai/harness/memory/derive.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import type { StepSummary } from "@inflexa-ai/harness/schemas/step-summary.js";
import type { AnalysisStep, RunnerBrief } from "@inflexa-ai/harness/schemas/workflow-state.js";
import { stepSummaryPaths } from "@inflexa-ai/harness/workspace/paths.js";

import type { ToolScripts } from "./agent.js";
import { projectFileTools } from "./downloads.js";
import { chatHandleOf } from "@inflexa-ai/harness/inbox/agent-kinds.js";
import { instanceItem } from "./kinds.js";

export type EvalRun = {
    readonly run: RunAgentRun;
    readonly summaries: readonly StepSummary[];
    /** The text of the output files that the case needs, by path below the folder of the run, for example `T1S2/output/table.csv`. */
    readonly files?: Readonly<Record<string, string>>;
    /** What the memory of the analysis holds at the start of the run. Absent: nothing. */
    readonly soFar?: AnalysisSoFar;
};

export const EVAL_RUN_ID = "0193f7a2-9e4b-7c00-8d3c-4b6e0f1a2c33";

/** One step of the plan of a run, with the fields that the seed of the run agent shows. */
export function planStep(id: string, name: string, question: string, dependsOn: readonly string[] = []): AnalysisStep {
    return {
        id,
        name,
        track: id.slice(0, 2),
        step_type: "analysis",
        question,
        acceptance_criteria: [`The step answers: ${question}`],
        depends_on: [...dependsOn],
        status: "pending",
        agent: "analyst",
        maxSteps: 40,
    };
}

export function evalRun(args: {
    readonly planSummary: string;
    readonly brief: RunnerBrief;
    readonly steps: readonly AnalysisStep[];
    readonly summaries?: readonly StepSummary[];
    readonly files?: Readonly<Record<string, string>>;
    readonly synthesisEnabled?: boolean;
}): EvalRun {
    return {
        run: {
            runId: EVAL_RUN_ID,
            analysisId: "analysis-001",
            handle: runAgentHandleOf(EVAL_RUN_ID),
            brief: args.brief,
            synthesisEnabled: args.synthesisEnabled ?? true,
            reusedStepRunById: {},
            steps: args.steps,
            planSummary: args.planSummary,
        },
        summaries: args.summaries ?? [],
        files: args.files,
    };
}

/** The first message of the run agent. The eval has no data profile. */
export function runSeedOf(evalRun: EvalRun): string {
    return composeRunAgentSeed(evalRun.run, [], evalRun.soFar ?? EMPTY_ANALYSIS_SO_FAR);
}

function summaryPathOf(evalRun: EvalRun, stepId: string): string {
    const [current] = stepSummaryPaths(evalRun.run.runId, stepId);
    return current;
}

/** The submits of the steps, coalesced into one item that names the latest step, as the scheduler puts them. */
function stepsSubmitted(evalRun: EvalRun): LoopMessage[] {
    const latest = evalRun.summaries.at(-1);
    if (latest === undefined) return [];
    const { runId } = evalRun.run;
    return [
        instanceItem(
            "step.submitted",
            `run:${runId}`,
            { runId, stepId: latest.stepId, summaryPath: summaryPathOf(evalRun, latest.stepId) },
            evalRun.summaries.length,
        ),
    ];
}

/** The end of the steps: each step with a summary completed, and each other step of the plan did not. */
function stepsEnded(evalRun: EvalRun): LoopMessage {
    const { runId, steps, synthesisEnabled } = evalRun.run;
    const completed = evalRun.summaries.map((summary) => summary.stepId);
    return instanceItem("run.steps.ended", `run:${runId}`, {
        runId,
        completed,
        failed: steps.map((step) => step.id).filter((id) => !completed.includes(id)),
        synthesis: synthesisEnabled,
        summaries: completed.length > 0,
        methods: "",
    });
}

/** The ask of a running step to the run agent, as the step instance puts it. */
function stepAsk(evalRun: EvalRun, stepId: string, question: string): LoopMessage {
    const instance = `step-thread-${stepId}`;
    return instanceItem("agent.ask", `instance:${instance}`, {
        from: stepId,
        instance,
        generation: 0,
        askId: `${instance}:ask-1`,
        question,
        stepId,
    });
}

/** A message of a chat to the run agent while the run runs, as the send of the chat puts it. */
function chatMessage(evalRun: EvalRun, text: string): LoopMessage {
    const chat = "thread-chat-1";
    return instanceItem("agent.message", `thread:${chat}`, {
        from: chatHandleOf(chat),
        to: evalRun.run.handle,
        instance: `run-thread-${evalRun.run.runId}`,
        generation: 0,
        callId: "chat-call-1",
        text,
        replyTo: chat,
    });
}

/** The event that opens a turn of the run agent: the end of the steps, the ask of a running step, or a message of the chat. */
export type RunnerTurn = "steps ended" | { readonly ask: string; readonly stepId: string } | { readonly chat: string };

/** The input of a turn of the run agent: its seed, the coalesced submits of the steps, then the event. */
export function runnerInput(evalRun: EvalRun, turn: RunnerTurn): LoopMessage[] {
    const event = turn === "steps ended" ? stepsEnded(evalRun) : "ask" in turn ? stepAsk(evalRun, turn.stepId, turn.ask) : chatMessage(evalRun, turn.chat);
    return [{ role: "user", content: runSeedOf(evalRun) }, ...stepsSubmitted(evalRun), event];
}

/** The file tools of the run agent over the folder of its run: the summary of each step, and the files of the case. */
export function runFileTools(evalRun: EvalRun): ToolScripts {
    return projectFileTools({}, [], Object.fromEntries(Object.entries(runTexts(evalRun)).map(([path, text]) => [`/${evalRun.run.analysisId}/${path}`, text])));
}

/** The text of each file of the run by its workspace path. */
export function runTexts(evalRun: EvalRun): Record<string, string> {
    return {
        ...Object.fromEntries(evalRun.summaries.map((summary) => [summaryPathOf(evalRun, summary.stepId), summary.markdown])),
        ...Object.fromEntries(Object.entries(evalRun.files ?? {}).map(([path, text]) => [`runs/${evalRun.run.runId}/${path}`, text])),
    };
}
