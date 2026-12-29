/**
 * The run of a run agent case: the run that the seed describes, the step summaries that the steps wrote, and the items
 * of the run, rendered through the kind registry of the harness as the turn of the run agent gets them.
 */

import { composeRunAgentSeed, runAgentHandleOf, type RunAgentRun } from "@inflexa-ai/harness/agents/run-agent.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { EMPTY_ANALYSIS_SO_FAR, type AnalysisSoFar } from "@inflexa-ai/harness/memory/derive.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import type { StepSummary } from "@inflexa-ai/harness/schemas/step-summary.js";
import type { AnalysisStep, RunnerBrief } from "@inflexa-ai/harness/schemas/workflow-state.js";
import { stepSummaryPaths } from "@inflexa-ai/harness/workspace/paths.js";

import { REAL_TOOL, type ToolScript } from "./agent.js";
import { chatHandleOf } from "@inflexa-ai/harness/inbox/agent-kinds.js";
import { inboxItem } from "./kinds.js";

export type EvalRun = {
    readonly run: RunAgentRun;
    readonly summaries: readonly StepSummary[];
    /** What the memory of the analysis holds at the start of the run. Absent: nothing. */
    readonly soFar?: AnalysisSoFar;
};

const RUN_ID = "0193f7a2-9e4b-7c00-8d3c-4b6e0f1a2c33";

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
    readonly synthesisEnabled?: boolean;
}): EvalRun {
    return {
        run: {
            runId: RUN_ID,
            analysisId: "analysis-001",
            handle: runAgentHandleOf(RUN_ID),
            brief: args.brief,
            synthesisEnabled: args.synthesisEnabled ?? true,
            reusedStepRunById: {},
            steps: args.steps,
            planSummary: args.planSummary,
        },
        summaries: args.summaries ?? [],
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
export function stepsSubmitted(evalRun: EvalRun): LoopMessage[] {
    const latest = evalRun.summaries.at(-1);
    if (latest === undefined) return [];
    const { runId } = evalRun.run;
    return [
        inboxItem(
            "step.submitted",
            `run:${runId}`,
            { runId, stepId: latest.stepId, summaryPath: summaryPathOf(evalRun, latest.stepId) },
            evalRun.summaries.length,
        ),
    ];
}

/** The end of the steps: each step with a summary completed, and each other step of the plan did not. */
export function stepsEnded(evalRun: EvalRun): LoopMessage {
    const { runId, steps, synthesisEnabled } = evalRun.run;
    const completed = evalRun.summaries.map((summary) => summary.stepId);
    return inboxItem("run.steps.ended", `run:${runId}`, {
        runId,
        completed,
        failed: steps.map((step) => step.id).filter((id) => !completed.includes(id)),
        synthesis: synthesisEnabled,
        summaries: completed.length > 0,
        methods: "",
    });
}

/** The items of the turn after the end of the steps: the coalesced submits, then the end. */
export function synthesisItems(evalRun: EvalRun): LoopMessage[] {
    return [...stepsSubmitted(evalRun), stepsEnded(evalRun)];
}

/** The ask of a running step to the run agent, as the step instance puts it. */
export function stepAsk(evalRun: EvalRun, stepId: string, question: string): LoopMessage {
    const instance = `step-thread-${stepId}`;
    return inboxItem("agent.ask", `instance:${instance}`, {
        from: stepId,
        instance,
        generation: 0,
        askId: `${instance}:ask-1`,
        question,
        stepId,
    });
}

/** A message of a chat to the run agent while the run runs, as the send of the chat puts it. */
export function chatMessage(evalRun: EvalRun, text: string): LoopMessage {
    const chat = "thread-chat-1";
    return inboxItem("agent.message", `thread:${chat}`, {
        from: chatHandleOf(chat),
        to: evalRun.run.handle,
        instance: `run-thread-${evalRun.run.runId}`,
        generation: 0,
        callId: "chat-call-1",
        text,
        replyTo: chat,
    });
}

/** `read_file` that gives the summary of each step at its path, and `fallback` for each other path. */
export function withSummaryReads(evalRun: EvalRun, fallback: ToolScript | undefined): ToolScript {
    return (input, written) => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        const summary = evalRun.summaries.find((entry) => path.endsWith(summaryPathOf(evalRun, entry.stepId)));
        if (summary !== undefined) return { ok: { status: "ok", path, mode: "full", content: summary.markdown } };
        if (fallback === undefined) return { ok: { status: "not_found", path } };
        if (typeof fallback === "function") return fallback(input, written);
        if (fallback === REAL_TOOL) throw new Error("read_file of a run agent case has no real tool");
        return fallback;
    };
}
