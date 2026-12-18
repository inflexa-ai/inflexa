/**
 * inspectRun — a thin read of the runs of the current analysis: which runs ran, which run agent owns each run, and
 * where the outputs are. A question of why goes to the run agent with `send_to_agent`, and the end of a run arrives as
 * the report of its run agent.
 *
 * List mode puts the running runs first and is paged. Targeted mode gives the run, its steps, and the output location of
 * each step that started. It never waits.
 */

import { ok, type Result } from "neverthrow";
import type { QueryConfig } from "pg";
import { z } from "zod";

import { runAgentHandleOf } from "../../agents/run-agent.js";
import { scopeResource } from "../../auth/types.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { queryRun, queryRunsForInspection, queryStepsByRun, queryStepSummaryPaths } from "../../state/index.js";
import { countEndedStepsByRuns } from "../../state/step-executions.js";
import type { CortexRunRow, StepExecutionRow } from "../../state/schema.js";
import { runStepDir, STEP_WORK_DIR, stepSummaryPaths, SYNTHESIS_STEP_ID } from "../../workspace/paths.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

const DEFAULT_PAGE_SIZE = 50;

/** The statuses of a step that ended: the step runs no more. */
const ENDED_STEP_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "blocked", "skipped", "canceled"]);

type FormattedRun = {
    runId: string;
    /** The handle of the run agent that owns the run. */
    agent: string;
    planId: string | null;
    status: CortexRunRow["status"];
    startedAt: string;
    completedAt: string | null;
    steps: { ended: number; total: number };
    synthesisPath?: string;
};

type FormattedStep = {
    stepId: string;
    agentId: string;
    status: string;
    /** The working directory of a step that started. */
    outputDir?: string;
    /** The summary of a step that submitted one. */
    summaryPath?: string;
};

type InspectRunOutput =
    | { runs: FormattedRun[]; total: number; page: number; pageSize: number; hasMore: boolean }
    | { notFound: true; message: string }
    | { run: FormattedRun; steps: FormattedStep[] };

function formatRun(r: CortexRunRow, counts: { ended: number; total: number }): FormattedRun {
    const run: FormattedRun = {
        runId: r.runId,
        agent: runAgentHandleOf(r.runId),
        planId: r.planId,
        status: r.status,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        steps: counts,
    };
    // The run row is the authority on whether `synthesis.json` exists.
    if (r.synthesisStatus === "produced") run.synthesisPath = `runs/${r.runId}/synthesis.json`;
    return run;
}

/** The ended steps against the plan steps of a run. The reserved synthesis row is no step. */
function countsOf(steps: readonly StepExecutionRow[]): { ended: number; total: number } {
    const planSteps = steps.filter((step) => step.stepId !== SYNTHESIS_STEP_ID);
    return { ended: planSteps.filter((step) => ENDED_STEP_STATUSES.has(step.status)).length, total: planSteps.length };
}

/**
 * The steps of a run with their output locations. A step that a retry reused holds its files in the run that ran it.
 * `summaryPaths` holds the registered summary of each step for each run that holds steps; a completed step with no
 * registered summary ran before the summary role existed, and it holds its summary at the path of that time.
 */
function formatSteps(runId: string, stepRows: readonly StepExecutionRow[], summaryPaths: ReadonlyMap<string, ReadonlyMap<string, string>>): FormattedStep[] {
    return stepRows
        .filter((s) => s.stepId !== SYNTHESIS_STEP_ID)
        .map((s) => {
            const step: FormattedStep = { stepId: s.stepId, agentId: s.agentId, status: s.status };
            const filesRunId = s.reusedFromRunId ?? runId;
            if (s.status !== "pending" && s.status !== "skipped") step.outputDir = `${runStepDir(filesRunId, s.stepId)}/${STEP_WORK_DIR}`;
            const summary = summaryPaths.get(filesRunId)?.get(s.stepId) ?? (s.status === "completed" ? stepSummaryPaths(filesRunId, s.stepId)[1] : undefined);
            if (summary !== undefined) step.summaryPath = summary;
            return step;
        });
}

const inputSchema = z
    .object({
        runId: z.string().optional().describe("Specific run to inspect. Omit to list runs."),
        page: z.number().int().min(1).optional().describe("List page, starting at 1. Valid only without runId."),
        pageSize: z.number().int().min(1).max(100).optional().describe("Rows per list page (1-100). Valid only without runId."),
    })
    .superRefine((input, refinement) => {
        if (input.runId && (input.page !== undefined || input.pageSize !== undefined)) {
            refinement.addIssue({
                code: "custom",
                message: "page and pageSize are valid only when runId is omitted",
                path: input.page !== undefined ? ["page"] : ["pageSize"],
            });
        }
    });

/**
 * The pool surface this tool reads: one query whose rows the state row parsers type. A computed test fake
 * satisfies this shape directly, where the row-generic of `Querier` cannot be implemented by a fake that
 * computes its rows.
 */
export type InspectRunQuerier = {
    query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

/** Build the run-inspection tool. */
export function createInspectRunTool(pool: InspectRunQuerier): Tool<z.infer<typeof inputSchema>, InspectRunOutput> {
    return defineTool({
        id: "inspect_run",
        concurrent: true,
        description:
            "Read where the runs of this analysis are: the runs, the run agent that owns each run, the status of each step, and the location of its outputs. " +
            "Without a runId, returns a paged list (running runs first, then each other run) with total and hasMore. " +
            "With a runId, returns the run and its steps: the working directory of each step that started, the summary of each step that submitted one, " +
            "and the synthesis when the run has one. The tool never waits, and it tells no reason: ask the run agent why with send_to_agent. To wait for a run, call wait.",
        inputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        // The two calls do different work: one inspects a named run, the other
        // pages the list. Naming the run id is what separates repeated polls of
        // the same run from polls of different ones.
        describeCall: (input) => (input.runId === undefined ? `run list (page ${input.page ?? 1})` : input.runId),
        execute: async (input, ctx): Promise<Result<InspectRunOutput, ToolError>> => {
            const resourceId = scopeResource(ctx.session.scope).resourceId;

            if (!input.runId) {
                const page = input.page ?? 1;
                const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
                const offset = (page - 1) * pageSize;
                const result = unwrapOrThrow(await queryRunsForInspection(pool, resourceId, { limit: pageSize, offset }));
                const counts = unwrapOrThrow(
                    await countEndedStepsByRuns(
                        pool,
                        result.runs.map((run) => run.runId),
                    ),
                );
                const runs = result.runs.map((run) => formatRun(run, counts.get(run.runId) ?? { ended: 0, total: 0 }));
                return ok({ runs, total: result.total, page, pageSize, hasMore: offset + result.runs.length < result.total });
            }

            const run = unwrapOrThrow(await queryRun(pool, input.runId));
            if (!run || run.analysisId !== resourceId) {
                return ok({ notFound: true, message: `Run ${input.runId} was not found in this analysis.` });
            }
            const stepRows = unwrapOrThrow(await queryStepsByRun(pool, input.runId));
            const filesRunIds = new Set([input.runId, ...stepRows.flatMap((s) => (s.reusedFromRunId === null ? [] : [s.reusedFromRunId]))]);
            const summaryPaths = new Map<string, ReadonlyMap<string, string>>();
            for (const filesRunId of filesRunIds) summaryPaths.set(filesRunId, unwrapOrThrow(await queryStepSummaryPaths(pool, resourceId, filesRunId)));
            return ok({ run: formatRun(run, countsOf(stepRows)), steps: formatSteps(input.runId, stepRows, summaryPaths) });
        },
    });
}
