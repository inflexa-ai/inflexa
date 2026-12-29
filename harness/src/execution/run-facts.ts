/** The facts of a run for the provenance log: its start, the end of each step that it started, and its end. */

import { err, ok, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { within } from "../lib/async-utils.js";
import type { DbError, TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { ProvFact } from "../provenance/event-map.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import { queryRun, type RunRowQuerier } from "../state/runs.js";
import type { CortexRunRow, StepExecutionRow } from "../state/schema.js";
import { type EndedStep, endOpenSteps, queryStepsByRun } from "../state/step-executions.js";
import { SYNTHESIS_STEP_ID } from "../workspace/paths.js";
import type { ProjectView, ProjectViewFailure } from "../workspace/project-view.js";

type RunStart = Extract<ProvFact, { type: "run_started" }>;
type RunEndFact = Extract<ProvFact, { type: "run_completed" }>;
type StepEndStatus = Extract<ProvFact, { type: "step_completed" }>["status"];

const FOLDERS_ANSWER_MS = 30_000;

/** The ids of the source folders that a run can see. A host that does not give them in time must not stop the run. */
export async function sourceFoldersOf(
    askView: () => ResultAsync<ProjectView, ProjectViewFailure>,
    logger: Logger,
    answerMs: number = FOLDERS_ANSWER_MS,
): Promise<RunStart["indexRootIds"]> {
    const answer = await within(
        answerMs,
        askView()
            .map(({ project }) => project.indexRoots.map(({ indexRootId }) => indexRootId))
            .mapErr((failure) => (failure.kind === "port_failed" ? failure.cause : new Error(failure.reason))),
    );
    return (answer ?? err(new Error(`no answer in ${String(answerMs)} ms`))).match(
        (indexRootIds) => indexRootIds,
        (cause) => {
            logger.warn("the provenance log does not name the source folders of a run, because the host did not give them", logger.errorFields(cause));
            return "unknown";
        },
    );
}

/** How a step of this run ended, or `undefined` for a step that this run did not start. An ended run has no open step. */
function endOfStep({ stepId, status, startedAt, reusedFromRunId }: StepExecutionRow): StepEndStatus | undefined {
    if (startedAt === null || reusedFromRunId !== null || stepId === SYNTHESIS_STEP_ID) return undefined;
    switch (status) {
        case "completed":
        case "failed":
        case "canceled":
            return status;
        case "blocked":
            return "failed";
        case "pending":
        case "running":
        case "skipped":
            return undefined;
        default: {
            const exhaustive: never = status;
            return exhaustive;
        }
    }
}

function factsOfStep(step: StepExecutionRow): ProvFact[] {
    const status = endOfStep(step);
    if (status === undefined || step.completedAt === null) return [];
    const { analysisId, runId, stepId, models, durationMs } = step;
    return [
        { type: "step_completed", analysisId, runId, stepId, status, models, durationMs: durationMs ?? undefined, atMs: Date.parse(step.completedAt) },
        { type: "step_reads", analysisId, runId, stepId, reads: "cut" },
    ];
}

/** The end of a run as its row says it. The body gives the time of its checkpoint, which a wait for the database does not move. */
function endOfRow({ analysisId, runId, status, completedAt }: CortexRunRow, bodyEndedAtMs: number | undefined): Result<RunEndFact, DbError> {
    if (status === "running" || completedAt === null) return err(unreadable(`the row of the run ${runId} has no end`));
    const end = { type: "run_completed", analysisId, runId, status } as const;
    return ok(bodyEndedAtMs === undefined ? { ...end, endedBy: "external", atMs: Date.parse(completedAt) } : { ...end, endedBy: "body", atMs: bodyEndedAtMs });
}

function unreadable(reason: string): DbError {
    // `canPassLater` reads each other error with no code of the server as a lost connection.
    return { type: "query_failed", op: "runFacts.runEndFacts", cause: new RangeError(reason) };
}

/**
 * The facts of the end of a run, from its rows. The body of the run gives the time at which it ended. A step row that no parse
 * accepts costs the ends of the steps, and not the end of the run.
 */
export function runEndFacts(q: RunRowQuerier, runId: string, logger: Logger, bodyEndedAtMs?: number): ResultAsync<ProvFact[], DbError> {
    return queryRun(q, runId)
        .andThen((run) => (run === null ? err(unreadable(`the run ${runId} has no row`)) : ok(run)))
        .andThen((run) => {
            const { analysisId, userId, startedAt } = run;
            const start: RunStart = { type: "run_started", analysisId, runId, userId, indexRootIds: "unknown", atMs: Date.parse(startedAt) };
            return endOfRow(run, bodyEndedAtMs).map((ended) => ({ start, ended }));
        })
        .andThen(({ start, ended }) =>
            queryStepsByRun(q, runId)
                .map((steps) => steps.flatMap(factsOfStep))
                .orElse((error) => {
                    if (!(error.cause instanceof z.ZodError)) return err(error);
                    logger.error("the steps of a run cannot be read, thus the provenance log gets the end of the run and not of its steps", {
                        runId,
                        ...logger.errorFields(error.cause),
                    });
                    return ok([]);
                })
                .map((steps) => [start, ...steps, ended]),
        );
}

/** What a writer that ends runs needs to keep their facts. With no recorder, the host has no log. */
export type RunEndKeeper = { readonly recorder: ProvFactKeeper | undefined; readonly logger: Logger };

/**
 * The rest of the end of a run, for the writer that ended its row with `client` and holds its lock: it ends the open steps and
 * keeps the facts of the end. It gives the steps that it ended. No other code keeps the end of a run, thus the log has an end
 * only when the row has it.
 */
export function finishRunEnd(
    { recorder, logger }: RunEndKeeper,
    client: TransactionQuerier,
    runId: string,
    openSteps: { readonly reason: string; readonly failed?: readonly string[] },
    bodyEndedAtMs?: number,
): ResultAsync<EndedStep[], DbError> {
    const ended = endOpenSteps(client, runId, openSteps);
    if (recorder === undefined) return ended;
    return ended.andThrough(() => runEndFacts(client, runId, logger, bodyEndedAtMs).andThen((facts) => recorder.recordIn(client, facts)));
}
