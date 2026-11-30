/**
 * inspectRun — inspect workflow runs for the current analysis.
 *
 * List mode puts the running runs first and is paged. Targeted mode makes readiness explicit, and it never waits: the
 * end of a run reaches the thread that launched it as an item of its inbox.
 */

import { ok, type Result } from "neverthrow";
import type { QueryConfig } from "pg";
import { z } from "zod";

import { scopeResource } from "../../auth/types.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { queryRun, queryRunsForInspection, queryStepsByRun, queryStepSummaryPaths } from "../../state/index.js";
import type { PauseRecord } from "../../state/paused-work.js";
import { queryPausesOfWork } from "../../state/paused-work.js";
import type { PauseCause } from "../../contracts/chat-parts.js";
import type { CortexRunRow, StepExecutionRow } from "../../state/schema.js";
import { SYNTHESIS_STEP_ID, stepSummaryPaths } from "../../workspace/paths.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

const DEFAULT_PAGE_SIZE = 50;

type FormattedRun = {
    runId: string;
    workflowName: string;
    status: CortexRunRow["status"];
    startedAt: string;
    completedAt: string | null;
    planId: string | null;
    synthesisPath: string | null;
    synthesisStatus: CortexRunRow["synthesisStatus"];
    error: string | null | undefined;
    synthesisReason?: string;
};

type FormattedStep = {
    stepId: string;
    agentId: string;
    wave: number;
    status: string;
    summaryPath?: string;
    durationMs?: number | null;
    error?: string | null;
    attempts?: number | null;
    lastErrorClass?: string | null;
    finishReason?: string | null;
    hitMaxSteps?: boolean | null;
};

type InspectRunOutput =
    | { runs: FormattedRun[]; total: number; page: number; pageSize: number; hasMore: boolean }
    | { inspectionState: "not_found"; message: string }
    | {
          inspectionState: "paused";
          message: string;
          run: FormattedRun;
          steps: FormattedStep[];
          /** Each workflow of the run that waits: a step, or the synthesis. */
          pauses: { state: "retrying" | "paused"; cause: PauseCause; attempt: number; retryAt?: string }[];
      }
    | {
          inspectionState: "in_progress" | "terminal";
          message: string;
          run: FormattedRun;
          steps: FormattedStep[];
          elapsedMs?: number;
      };

function isTerminal(status: CortexRunRow["status"]): boolean {
    return status === "completed" || status === "partial" || status === "failed" || status === "canceled";
}

function formatRun(r: CortexRunRow, verbose: boolean, exposePaths = isTerminal(r.status)): FormattedRun {
    const run = {
        runId: r.runId,
        workflowName: r.workflowName,
        status: r.status,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        planId: r.planId,
        synthesisPath: exposePaths && r.synthesisStatus === "produced" ? `runs/${r.runId}/synthesis.json` : null,
        synthesisStatus: r.synthesisStatus,
        error: verbose ? (r.error ?? null) : undefined,
    };
    if (r.synthesisReason !== null) return { ...run, synthesisReason: r.synthesisReason };
    return run;
}

/**
 * The steps of a run. `summaryPaths` holds the registered summary of each step; a step with no registered summary
 * ran before the summary role existed, and it holds its summary at the path of that time.
 */
function formatSteps(
    runId: string,
    stepRows: StepExecutionRow[],
    verbose: boolean,
    exposePaths: boolean,
    summaryPaths: ReadonlyMap<string, string>,
): FormattedStep[] {
    return stepRows.map((s) => {
        const step: { -readonly [K in keyof FormattedStep]: FormattedStep[K] } = {
            stepId: s.stepId,
            agentId: s.agentId,
            wave: s.wave,
            status: s.status,
        };
        if (exposePaths && s.status !== "pending" && s.status !== "skipped" && s.stepId !== SYNTHESIS_STEP_ID) {
            step.summaryPath = summaryPaths.get(s.stepId) ?? stepSummaryPaths(runId, s.stepId)[1];
        }
        if (verbose) {
            step.durationMs = s.durationMs;
            step.error = s.error;
            step.attempts = s.attempts;
            step.lastErrorClass = s.lastErrorClass;
            step.finishReason = s.finishReason;
            step.hitMaxSteps = s.hitMaxSteps;
        }
        return step;
    });
}

const inputSchema = z
    .object({
        runId: z.string().optional().describe("Specific run to inspect. Omit to list runs."),
        page: z.number().int().min(1).optional().describe("List page, starting at 1. Valid only without runId."),
        pageSize: z.number().int().min(1).max(100).optional().describe("Rows per list page (1-100). Valid only without runId."),
        includeDiagnostics: z
            .boolean()
            .optional()
            .describe(
                "Include failure/retry telemetry: run.error and step.{durationMs,error,attempts,lastErrorClass,finishReason,hitMaxSteps}. Default false.",
            ),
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

/** Build the run-inspection tool. `now` gives the clock of the elapsed time. */
export function createInspectRunTool(pool: InspectRunQuerier, now: () => number = Date.now): Tool<z.infer<typeof inputSchema>, InspectRunOutput> {
    return defineTool({
        id: "inspect_run",
        concurrent: true,
        description:
            "Inspect workflow runs for this analysis. The end of a run that this thread launched arrives as a message; this tool reads the details. " +
            "Without a runId, returns a paged list (running runs first, then each other run) with total and hasMore. " +
            "With a runId, returns the run, its steps, and an inspectionState: not_found; in_progress; paused (a step waits until the user resumes or stops the run, and pauses gives each cause); " +
            "or terminal (run.status completed, partial, failed, or canceled). " +
            "Output paths appear only on a terminal run: run.synthesisPath when synthesisStatus is produced, and the summaryPath of each step that ran. " +
            "The tool never waits. To wait for a run, call wait. " +
            "Default response is lightweight — pass includeDiagnostics:true to add error/duration/retry telemetry.",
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
            const verbose = input.includeDiagnostics === true;

            if (!input.runId) {
                const page = input.page ?? 1;
                const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
                const offset = (page - 1) * pageSize;
                const result = unwrapOrThrow(await queryRunsForInspection(pool, resourceId, { limit: pageSize, offset }));
                return ok({
                    runs: result.runs.map((run) => formatRun(run, verbose)),
                    total: result.total,
                    page,
                    pageSize,
                    hasMore: offset + result.runs.length < result.total,
                });
            }

            const run = unwrapOrThrow(await queryRun(pool, input.runId));
            if (!run || run.analysisId !== resourceId) {
                return ok({ inspectionState: "not_found", message: `Run ${input.runId} was not found in this analysis.` });
            }

            const pauses: PauseRecord[] = run.status === "running" ? unwrapOrThrow(await queryPausesOfWork(pool, resourceId, input.runId)) : [];

            const terminal = isTerminal(run.status);
            const stepRows = unwrapOrThrow(await queryStepsByRun(pool, input.runId));
            const summaryPaths = terminal ? unwrapOrThrow(await queryStepSummaryPaths(pool, resourceId, input.runId)) : new Map<string, string>();
            const steps = formatSteps(input.runId, stepRows, verbose, terminal, summaryPaths);

            if (run.status === "running" && pauses.length > 0) {
                return ok({
                    inspectionState: "paused",
                    message:
                        "This run waits in a pause, and results are not ready. Tell the user the cause of each pause. " +
                        "The user can resume the run or stop it. A pause in the state retrying also sends its request again at retryAt.",
                    run: formatRun(run, verbose, false),
                    steps,
                    pauses: pauses.map((pause) => ({ state: pause.state, cause: pause.cause, attempt: pause.attempt, retryAt: pause.retryAt })),
                });
            }

            if (run.status === "running") {
                return ok({
                    inspectionState: "in_progress",
                    message: "This run is in progress. Results are not ready.",
                    run: formatRun(run, verbose, false),
                    steps,
                    elapsedMs: Math.max(0, now() - Date.parse(run.startedAt)),
                });
            }

            return ok({
                inspectionState: "terminal",
                message: `This run is terminal with status ${run.status}.`,
                run: formatRun(run, verbose, true),
                steps,
            });
        },
    });
}
