/** The facts of a run of a chat case, and what the harness gives the chat agent from them: the ledger and the report of the run agent. */

import { runAgentHandleOf } from "@inflexa-ai/harness/agents/run-agent.js";
import { synthesisReadyText } from "@inflexa-ai/harness/agents/run-agent-turn.js";
import { approvalRecordText } from "@inflexa-ai/harness/app/approve-plan.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import type { RunSynthesis } from "@inflexa-ai/harness/schemas/run-synthesis.js";
import { runReportPayload } from "@inflexa-ai/harness/workflows/execute-analysis.js";
import { runDir, runStepDir, STEP_WORK_DIR, stepSummaryPaths } from "@inflexa-ai/harness/workspace/paths.js";

import type { ScriptedResult, ToolResults } from "./agent.js";
import { threadRecord } from "./case.js";
import { inboxItem, type RenderedItem } from "./kinds.js";

type StepStatus = "pending" | "running" | "completed" | "failed" | "blocked" | "skipped";

export type RunFacts = {
    readonly runId: string;
    readonly planId: string;
    /** The status of each step, by its id, in the order of the plan. */
    readonly steps: Readonly<Record<string, StepStatus>>;
    /** The findings of the synthesis. Absent: the run agent submitted none. */
    readonly findings?: readonly Pick<RunSynthesis["findings"][number], "title">[];
};

/** The steps of a plan of which the first `ended` completed, and the next one runs. */
export function stepsRunning(steps: readonly string[], ended: number): RunFacts["steps"] {
    return Object.fromEntries(steps.map((step, index) => [step, index < ended ? "completed" : index === ended ? "running" : "pending"]));
}

export function stepsCompleted(steps: readonly string[]): RunFacts["steps"] {
    return Object.fromEntries(steps.map((step) => [step, "completed"]));
}

/** The status that the run workflow gives a run with these steps. */
function statusOf({ steps }: RunFacts): "running" | "completed" | "partial" | "failed" {
    const all = Object.values(steps);
    if (all.some((status) => status === "running" || status === "pending")) return "running";
    if (all.every((status) => status === "completed")) return "completed";
    return all.includes("completed") ? "partial" : "failed";
}

export const synthesisPathOf = (runId: string): string => `${runDir(runId)}/synthesis.json`;

/** `inspect_run` of a project with the one run `facts`: the list for a call with no run id, and the run with its steps for its id. */
export function runLedger(facts: RunFacts): (input: unknown) => ScriptedResult<ToolResults["inspect_run"]> {
    const { runId, planId, steps, findings } = facts;
    const status = statusOf(facts);
    const statuses = Object.values(steps);
    const run = {
        runId,
        agent: runAgentHandleOf(runId),
        planId,
        status,
        startedAt: "2026-10-27T09:12:04.000Z",
        completedAt: status === "running" ? null : "2026-10-27T09:41:37.000Z",
        steps: { ended: statuses.filter((step) => step !== "running" && step !== "pending").length, total: statuses.length },
        ...(findings === undefined ? {} : { synthesisPath: synthesisPathOf(runId) }),
    };
    return (input) => {
        const asked = parseUnknownRecord(input)?.runId;
        if (asked === undefined) return { ok: { runs: [run], total: 1, page: 1, pageSize: 50, hasMore: false } };
        if (asked !== runId) return { ok: { notFound: true, message: `Run ${String(asked)} was not found in this analysis.` } };
        return {
            ok: {
                run,
                steps: Object.entries(steps).map(([stepId, step]) => ({
                    stepId,
                    agentId: "analyst",
                    status: step,
                    ...(step === "pending" || step === "skipped" ? {} : { outputDir: `${runStepDir(runId, stepId)}/${STEP_WORK_DIR}` }),
                    ...(step === "completed" ? { summaryPath: stepSummaryPaths(runId, stepId)[0] } : {}),
                })),
            },
        };
    };
}

/** The answer of `inspect_run` to a call that names the run. */
export function runLedgerValue(facts: RunFacts): ToolResults["inspect_run"] {
    const result = runLedger(facts)({ runId: facts.runId });
    if ("error" in result) throw new Error(result.error);
    return result.ok;
}

/** The report of the run agent at the end of the run, as each subscribed thread gets it. */
export function runReport(facts: RunFacts & Required<Pick<RunFacts, "findings">>): RenderedItem {
    const { runId, findings } = facts;
    const status = statusOf(facts);
    if (status === "running") throw new Error(`the run ${runId} still runs, thus it has no report`);
    const path = synthesisPathOf(runId);
    const runThreadId = `run-thread-${runId}`;
    const outcome = { status: "produced", text: synthesisReadyText({ findings }, path), synthesisPath: path } as const;
    return inboxItem("agent.report", `instance:${runThreadId}`, runReportPayload({ runId, handle: runAgentHandleOf(runId), runThreadId, outcome, status }));
}

/** The record of an approval on the plan card, which starts the run of the plan. */
export function planApproved(planId: string, runId: string): LoopMessage {
    return threadRecord(approvalRecordText(planId, runId));
}
