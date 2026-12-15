import PQueue from "p-queue";

import type { RunDetail, RunSummary } from "../../api/runs.ts";
import { fail } from "../../lib/cli.ts";
import { describeClientError, DEFAULT_CLIENT_OPTS, type ClientOpts } from "../api.ts";
import { fetchRun, fetchRuns } from "../runs.ts";

/** The analysis that a command operates on: its id for the routes, and its name for the text. */
export type AnalysisTarget = {
    readonly id: string;
    readonly name: string;
};

/** How many runs `inflexa run --status` lists: the newest page, as before the server. */
const RUN_STATUS_PAGE = 50;

/** How many run details `inflexa run --status` reads at the same time. Each run is one request, because no route gives the steps of many runs. */
const RUN_DETAIL_CONCURRENCY = 4;

/** `inflexa run --status`: the newest runs of the analysis, each with its steps. A read only. */
export async function runStatus(analysis: AnalysisTarget, opts: ClientOpts = DEFAULT_CLIENT_OPTS): Promise<void> {
    const runs = (await fetchRuns(analysis.id, { perPage: RUN_STATUS_PAGE }, opts)).match(
        (list): RunSummary[] => list.runs,
        (e) => fail(describeClientError(e)),
    );
    if (runs.length === 0) {
        console.log(`  "${analysis.name}" has no runs yet. Launch one with \`inflexa run --plan <file>\`.`);
        return;
    }
    const queue = new PQueue({ concurrency: RUN_DETAIL_CONCURRENCY });
    // A run whose detail read fails still prints, with no steps.
    const details = await Promise.all(
        runs.map((run) =>
            queue.add(() =>
                fetchRun(analysis.id, run.runId, opts).match(
                    (detail): RunDetail | null => detail,
                    () => null,
                ),
            ),
        ),
    );
    console.log(`  Runs for "${analysis.name}" (${analysis.id}):`);
    for (const [i, run] of runs.entries()) {
        console.log("");
        console.log(`  ${run.runId}  [${run.status}]`);
        console.log(`    plan:       ${run.planTitle ?? "—"}`);
        console.log(`    started:    ${run.startedAt}`);
        if (run.completedAt) console.log(`    completed:  ${run.completedAt}`);
        if (run.error) console.log(`    error:      ${run.error}`);
        for (const step of details[i]?.steps ?? []) {
            const duration = step.durationMs !== null ? ` (${Math.round(step.durationMs / 1000)}s)` : "";
            const stepError = step.error ? `  ${step.error}` : "";
            console.log(`      - ${step.stepId}  ${step.status}  [${step.agentId}]${duration}${stepError}`);
        }
    }
}
