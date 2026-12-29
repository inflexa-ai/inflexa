/**
 * RunCanceler — the encapsulated external-cancel path for an `executeAnalysis` run.
 *
 * A cancelled DBOS workflow can never start another step, so the body's own
 * terminal block (`collectAndComplete`) can be unreachable once the cancel lands
 * and nothing converges: the run row stays `running` (blocking same-plan relaunch
 * through `queryActiveRun`'s active-status dedup) and pending step rows never
 * sweep. A step that started before the cancel still runs to its end, and its
 * run status write is conditional on a `running` row. This module is the
 * host-side counterpart: cancel the engine's parent + children, then converge
 * the ledgers the workflow would have.
 *
 * The writer that wins the conditional terminal write of the run row owns the
 * run end: the end of the open steps and the facts for the provenance log in the
 * transaction of that write, then the run emit, the charge close, and the mandate
 * revoke. This module does those acts only when its write changed the row. A
 * refused write means the body won the row and owns them; a failed transaction
 * leaves the row and the steps `running`, so a second cancel does all of it.
 *
 * One exception: after a failed status write the body does the run end and
 * records it as a workflow event (`run-end-record.ts`), while the row stays
 * `running`. This module reads that record before its terminal write. A present
 * record makes the terminal write carry the recorded status and error, and the
 * steps and the facts end with it: the body did the other acts. A failed read
 * writes no row, so a second cancel converges the run.
 *
 * The engine capability stays internal — the production default is the
 * purger's `DBOSClient`-backed child-cascading cancel, which needs no launched
 * engine (see `dbos-workflow-purger.ts` for why the static `DBOS` facade is
 * the wrong tool here). `cancelWorkflows` is an optional injected function over it.
 *
 * `endDeadRun` does the same convergence for a run whose workflow ended and whose row did not: DBOS gave the
 * workflow up after too many recoveries, or the status write of the body failed. DBOS runs no code of a workflow
 * that it gave up, thus only a later caller can end such a run. It acts under the session of that caller, because a
 * pause can have suspended the mandate of the run.
 *
 * No stream writes: `DBOS.writeStream` writes only from inside the workflow
 * that owns the stream, so the run-event reader (`run-event-stream.ts`)
 * synthesizes the terminal part from the run row.
 */

import type { WorkflowStatus } from "@dbos-inc/dbos-sdk";
import type { Pool } from "pg";
import { z } from "zod";

import type { AgentSession, RunSession } from "../auth/types.js";
import type { RunCharge, RunChargeOutcome } from "../billing/run-charge.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { deliverNotice } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { elapsedSinceIso, recordRunCompleted, recordStepCompleted } from "../lib/metrics.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import type { ProvenanceSeam, RunProvenanceEvent } from "../provenance/seam.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import type { Querier } from "../state/db.js";
import { lockRun, queryRun, updateRunStatus } from "../state/runs.js";
import type { CortexRunRow, RunStatus, StepExecutionRow } from "../state/schema.js";
import { type EndedStep, queryStepsByRun } from "../state/step-executions.js";
import { clearPausesOfWork } from "../state/paused-work.js";
import { abortPendingAsksOfRun } from "../tools/approval/queries.js";
import { runAgentOfRun, type AgentInstance } from "../state/agent-instances.js";
import { putRunItem } from "../inbox/run-items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { runOutside } from "../background/promote.js";
import { tryMutation, withTransaction, type DbError } from "../lib/db-result.js";
import { okAsync, type ResultAsync } from "neverthrow";
import { createDbosWorkflowPurger, dbosClientFor } from "./dbos-workflow-purger.js";
import type { RunAuthorizer } from "./run-authorizer.js";
import { finishRunEnd } from "./run-facts.js";
import { StoredRunSessionSchema } from "./run-input.js";
import { runEndIdOf } from "./run-launcher.js";
import { parseRecordedRunEnd, RUN_END_EVENT_KEY, type RecordedRunEnd } from "./run-end-record.js";

/** How this module ends a run whose body can not end it. */
type ExternalEnd = {
    readonly status: "canceled" | "failed";
    /** The reason stamped on the run row, on its cut steps, and on the revoke. */
    readonly reason: string;
    /** The text of the `run.failed` item for the subscribed threads. */
    readonly notice: string;
    readonly charge: RunChargeOutcome;
    /** Closes the charge, and goes with each event of the end. */
    readonly session: AgentSession;
    /** Revoke the mandate of the run, and give whether the host did it. */
    readonly revoke: (mandateId: string) => Promise<boolean>;
    /**
     * Close the charge and revoke the mandate before the terminal write, and reject when the host refuses one of the two.
     * The row then stays `running`, thus a later caller tries again.
     */
    readonly hostFirst?: true;
    /** The transaction of a retry already ended the row, the steps, and their facts, thus this end does each other act of the writer that won the row. */
    readonly rowEnded?: true;
};

/** The literal that `collectAndComplete` records for a cancel it observes from inside. */
export const EXTERNAL_CANCEL_REASON = "external_cancel";

/** The text of the `run.failed` item of a run that a person stopped. */
const STOPPED_NOTICE = "A person stopped the run.";

/** The error of a run that {@link EndDeadRun} ended. */
export const DEAD_RUN_REASON = "The workflow of the run ended before the run.";

const RunInputSchema = z.tuple([z.looseObject({ runSession: StoredRunSessionSchema })]);

/** The session without its frame, which names a different run. A host can take the run of an act from the frame. */
function withoutRunFrame({ identity, scope, provenance, auth }: AgentSession): AgentSession {
    return { identity, scope, provenance, auth };
}

export class UnknownRunError extends Error {
    constructor(readonly runId: string) {
        super(`no run exists for id ${runId}`);
        this.name = "UnknownRunError";
    }
}

export type CancelRunResult = {
    readonly runId: string;
    /** The DBOS parent workflow id — equal to `runId` by the launch contract
     * (`execute_analysis` launches with `workflowId: runId`). */
    readonly workflowId: string;
    readonly outcome: "canceled" | "already_terminal";
    /**
     * The run row's status after the cancel. `canceled` when this cancel won
     * the row; the run's own terminal status when it completed concurrently
     * (the conditional write refuses to clobber it).
     */
    readonly finalStatus: RunStatus;
    /** What actually converged. For the retry of a paused run, `charge` and `mandate` also speak of
     * the run that it continued. They are vacuously true when
     * there is nothing for this cancel to converge — a refused terminal write
     * (the body owns them) and, for `mandate`, a row with no persisted mandate id — so
     * hosts alert on any false flag. */
    readonly converged: {
        readonly steps: boolean;
        readonly charge: boolean;
        readonly mandate: boolean;
    };
};

export type RunCancelerDeps = {
    readonly pool: Pool;
    readonly runCharge: RunCharge;
    readonly runAuthorizer: RunAuthorizer;
    readonly logger?: Logger;
    /** Receives the end of a run that this canceler cancels. An absent binding, or a binding with no run emit, emits nothing. */
    readonly provenance?: ProvenanceSeam;
    /** Keeps the end of a run for the provenance log. Absent: the host has no log. */
    readonly provRecorder?: ProvFactKeeper;
    /** The engine cancel. Production default: the workflow
     * purger's `DBOSClient`-backed cancel, child-cascading and launch-free. */
    readonly cancelWorkflows?: (workflowIds: readonly string[]) => Promise<void>;
    /** The run end that the body recorded: `null` when it recorded none, a rejection when the read fails.
     * The value is unchecked engine data. Production default: `DBOSClient.getEvent` with a zero timeout. */
    readonly readRecordedRunEnd?: (runId: string) => Promise<unknown>;
    /** End the sandbox leases of the canceled workflows now, thus their machines and commands stop at once. */
    readonly releaseLeasesOf?: (workflowIds: readonly string[]) => Promise<void>;
    /** The inbox of the threads: a canceled run puts `run.failed` into each subscribed thread. Absent: the cancel puts no item. */
    readonly runItems?: { readonly kinds: KindRegistry; readonly wake: (threadId: string) => Promise<void> };
};

export type RunCanceler = {
    /**
     * Cancel the run's workflows and converge its ledgers. Rejects when the
     * engine cancel itself fails (retry-safe: nothing converged) or the run is
     * unknown; convergence-phase failures resolve with their flag false. The cancel of the retry of a paused run also
     * closes the charge and revokes the mandate of the run that it continued.
     */
    cancel(runId: string, session: AgentSession): Promise<CancelRunResult>;
};

/**
 * End a `running` run of the analysis of `session` as `failed` when its workflow ended, and give whether the run is over.
 * The run stays `running` until the host closed its charge and revoked its mandate under `session`. A run whose workflow still
 * works stays. Never rejects: a failure goes to the log and gives `false`, and the next call tries again.
 */
export type EndDeadRun = (runId: string, session: AgentSession) => Promise<boolean>;

/**
 * End the work of a paused run that a retry ended in the transaction of its launch: its workflows, its leases, its charge, and
 * its mandate. The pause suspended the mandate of the ended run, thus the end acts under the session of the retry. Only the
 * workflow that the launch of the retry enqueued calls it (`end-retried-run.ts`), thus it has one caller for each run. Rejects
 * when the engine cancel fails, thus the step that calls it tries again. After a crash it does each act again, as the recovery
 * of the body of a run does. It wakes no thread: it gives the threads to wake.
 */
export type EndRetriedRun = (runId: string, retryId: string) => Promise<readonly string[]>;

const TERMINAL: ReadonlySet<RunStatus> = new Set(["completed", "partial", "failed", "canceled"]);

export function createRunCanceler(deps: RunCancelerDeps): RunCanceler & { readonly endDeadRun: EndDeadRun; readonly endRetriedRun: EndRetriedRun } {
    const { pool, runCharge, runAuthorizer } = deps;
    const logger = (deps.logger ?? createNoopLogger()).named("run-canceler");

    // Lazy so a canceler built for a host that never cancels constructs no client;
    // one purger per factory (its client registers pool handlers — see its comment).
    let engineCancel = deps.cancelWorkflows;
    const cancelWorkflows = async (workflowIds: readonly string[]): Promise<void> => {
        engineCancel ??= (() => {
            const purger = createDbosWorkflowPurger({ pool, logger });
            return async (ids: readonly string[]): Promise<void> => {
                unwrapOrThrow(await purger.cancel([...ids]));
            };
        })();
        await engineCancel(workflowIds);
    };

    const readRecordedRunEnd =
        deps.readRecordedRunEnd ??
        (async (runId: string): Promise<unknown> => (await dbosClientFor(pool, logger)).getEvent<unknown>(runId, RUN_END_EVENT_KEY, 0));

    /** Steps whose child started (a persisted child workflow id) and has not written its terminal row. A retry that ended the row canceled them. */
    const incompleteSteps = async (runId: string, rowEnded = false): Promise<StepExecutionRow[]> =>
        unwrapOrThrow(await queryStepsByRun(pool, runId)).filter(
            (step) => step.childWorkflowId !== null && (step.completedAt === null || (rowEnded && step.status === "canceled")),
        );
    const childIds = (steps: readonly StepExecutionRow[]): string[] => steps.flatMap((step) => (step.childWorkflowId !== null ? [step.childWorkflowId] : []));

    const emitRunEvent = deps.provenance?.emitRunEvent;
    const emitGuarded = (event: RunProvenanceEvent, session: AgentSession): void => {
        if (emitRunEvent === undefined) return;
        try {
            emitRunEvent(event, session);
        } catch (err) {
            logger.error("the run emit of the provenance binding threw", { runId: event.runId, event: event.type, ...logger.errorFields(err) });
        }
    };

    /** Put `run.failed` into each subscribed thread of a canceled run, and give the threads whose item wakes. A failed put costs the item, never the cancel. */
    const putCanceledItem = async (runId: string, handle: string | undefined, error: string): Promise<readonly string[]> => {
        const items = deps.runItems;
        if (items === undefined) return [];
        const woken = await putRunItem(pool, items.kinds, {
            runId,
            kind: "run.failed",
            payload: { runId, agent: handle ?? null, error },
        });
        if (woken.isErr()) {
            logger.error("the run.failed item of a canceled run did not land", { runId, op: woken.error.op });
            return [];
        }
        return woken.value;
    };

    /** Wake the threads of an end. A caller can be a step, where DBOS refuses the start of the wake turn, thus the wake runs outside. */
    const wakeThreads = async (threadIds: readonly string[]): Promise<void> => {
        for (const threadId of threadIds) await runOutside(async () => await deps.runItems?.wake(threadId)).catch(() => undefined);
    };

    /**
     * Cancel each workflow of the run, and end its leases. It gives the steps that it cut, and the run agent. The child-cascading cancel walks the engine's own parent
     * ledger, which has a row the moment a child starts: that covers a child whose mark-running step has not yet committed
     * its child_workflow_id. The persisted ids are belt-and-braces over the lag of that ledger. The run agent owns the run:
     * its turn that runs ends with the steps, and it takes no later wake of the run.
     */
    const cancelWorkOf = async (
        runId: string,
        rowEnded?: boolean,
    ): Promise<{ readonly cutSteps: readonly StepExecutionRow[] | undefined; readonly runAgent: AgentInstance | null }> => {
        const knownChildren = childIds(await incompleteSteps(runId, rowEnded));
        const runAgent = unwrapOrThrow(await runAgentOfRun(pool, runId));
        await cancelWorkflows([runId, ...knownChildren, ...(runAgent?.activeTurnId === undefined ? [] : [runAgent.activeTurnId])]);
        // The steps the cancel cut: read after the cancel landed, so a child that
        // wrote its terminal row in the meantime is not among them.
        let cutSteps: StepExecutionRow[] | undefined;
        try {
            cutSteps = await incompleteSteps(runId, rowEnded);
            const late = childIds(cutSteps).filter((id) => !knownChildren.includes(id));
            if (late.length > 0) await cancelWorkflows(late);
        } catch (err) {
            logger.error("late-child cancel sweep failed", { runId, ...logger.errorFields(err) });
        }
        // Before the pauses clear: a lease that waits in a pause is ended through its pause row.
        if (deps.releaseLeasesOf !== undefined) {
            try {
                await deps.releaseLeasesOf([...new Set([runId, ...knownChildren, ...childIds(cutSteps ?? [])])]);
            } catch (err) {
                logger.error("the sandbox leases of the run did not end; the next sweep ends each one", { runId, ...logger.errorFields(err) });
            }
        }
        return { cutSteps, runAgent };
    };

    const closeCharge = ({ runId, analysisId }: Pick<CortexRunRow, "runId" | "analysisId">, end: ExternalEnd): Promise<boolean> =>
        deliverNotice(logger.with({ runId }), "RunCharge.close", runCharge.close({ analysisId, runId, outcome: end.charge, session: end.session }));

    /**
     * End the row of the run and its open steps, and keep their facts, in one transaction. It gives the steps that it ended, or
     * `undefined` when another writer ended the row.
     */
    const endRows = (
        run: Pick<CortexRunRow, "runId" | "analysisId">,
        { reason }: ExternalEnd,
        { status, error }: Pick<RecordedRunEnd, "status" | "error">,
    ): ResultAsync<EndedStep[] | undefined, DbError> =>
        withTransaction(pool, "runCanceler.endRows", (client) =>
            lockRun(client, run)
                .andThen(() => updateRunStatus(client, run.runId, status, error))
                .andThen((changed): ResultAsync<EndedStep[] | undefined, DbError> =>
                    changed ? finishRunEnd({ recorder: deps.provRecorder, logger }, client, run.runId, { reason }) : okAsync(undefined),
                ),
        );

    /** End the run. `wakes` holds the threads that the caller wakes after it. */
    const endRun = async (runId: string, end: ExternalEnd): Promise<{ readonly result: CancelRunResult; readonly wakes: readonly string[] }> => {
        const { session } = end;
        const row = unwrapOrThrow(await queryRun(pool, runId));
        if (row === null) throw new UnknownRunError(runId);
        if (end.rowEnded !== undefined && !TERMINAL.has(row.status)) throw new Error(`the row of the run ${runId} did not end, thus its work goes on`);
        const workflowId = runId;

        if (TERMINAL.has(row.status) && end.rowEnded === undefined) {
            return {
                result: {
                    runId,
                    workflowId,
                    outcome: "already_terminal",
                    finalStatus: row.status,
                    converged: { steps: false, charge: false, mandate: false },
                },
                wakes: [],
            };
        }

        const { cutSteps, runAgent } = await cancelWorkOf(runId, end.rowEnded);
        if (runAgent !== null) {
            const ended = await endRunAgent(pool, runAgent.threadId, end.status);
            if (ended.isErr()) logger.error("the run agent of the run did not end", { runId, op: ended.error.op });
        }
        // The cancel ended each wait of a paused step, and no workflow of the run deletes its row again.
        const cleared = await clearPausesOfWork(pool, runId);
        if (cleared.isErr()) logger.error("the pauses of the run did not clear", { runId, op: cleared.error.op });
        // The cancel also ended each wait of a step for an answer, thus its ask can never be answered.
        const aborted = await abortPendingAsksOfRun(pool, runId, new Date().toISOString());
        if (aborted.isErr()) logger.error("the asks of the run did not abort", { runId, op: aborted.error.op });

        // The run end that the body recorded after a failed status write. A value
        // that is not a recorded run end counts as a failed read.
        let recorded: RecordedRunEnd | null = null;
        let readFailed = false;
        try {
            const value = end.rowEnded === undefined ? await readRecordedRunEnd(runId) : null;
            if (value !== null && value !== undefined) {
                recorded = parseRecordedRunEnd(value);
                if (recorded === null) {
                    readFailed = true;
                    logger.error("the recorded run end has the wrong shape", { runId });
                }
            }
        } catch (err) {
            readFailed = true;
            logger.error("the read of the recorded run end failed", { runId, ...logger.errorFields(err) });
        }

        const endAtHost = async (): Promise<{ readonly charge: boolean; readonly mandate: boolean }> => {
            const closed = await closeCharge(row, end);
            return { charge: closed, mandate: row.mandateId === null || (await end.revoke(row.mandateId)) };
        };
        const atHost = end.hostFirst !== undefined && recorded === null && !readFailed ? await endAtHost() : undefined;
        if (atHost !== undefined && !(atHost.charge && atHost.mandate)) throw new Error(`the host refused the end of the run ${runId}`);

        // Convergence — each phase isolated so one failure skips nothing after it.
        // The terminal write has three outcomes: changed (this cancel won the row),
        // refused (the body won it), failed (the row is unchanged). A failed read of
        // the recorded run end is a failed write that never ran.
        // The steps end only with the row: after a failed transaction, the second cancel must still find them to emit their ends.
        let writeOutcome: "changed" | "refused" | "failed" = "failed";
        if (end.rowEnded !== undefined) {
            writeOutcome = "changed";
            countEndedSteps((cutSteps ?? []).map(({ agentId }) => ({ agentId, status: "canceled" })));
        } else if (!readFailed) {
            const ended = await endRows(row, end, recorded ?? { status: end.status, error: end.reason });
            if (ended.isErr()) {
                logger.error("the transaction that ends the run failed", { runId, op: ended.error.op, ...logger.errorFields(ended.error.cause) });
            } else {
                writeOutcome = ended.value === undefined ? "refused" : "changed";
                countEndedSteps(ended.value ?? []);
            }
        }

        const transitioned = writeOutcome === "changed";
        let wakes: readonly string[] = [];
        // A terminal step of the workflow that started before the cancel can still
        // write, but its write is conditional on a `running` row too. The first
        // write wins, and the run-end acts ride behind the write that won: a
        // refused write means the run settled on its own and its own terminal step
        // does them. A recorded run end means the body did the acts, so only the
        // run metric rides behind the repair write.
        if (transitioned && recorded !== null) {
            recordRunCompleted({ workflow: "analysis", status: recorded.status, durationMs: elapsedSinceIso(row.startedAt) });
        }
        if (transitioned && recorded === null) {
            recordRunCompleted({ workflow: "analysis", status: end.status, durationMs: elapsedSinceIso(row.startedAt) });
            wakes = await putCanceledItem(runId, runAgent?.handle, end.notice);

            // The end of the run rides the same condition. One wall-clock read stamps every event:
            // the canceler is not a workflow, so no replay fires these emits again.
            const atMs = Date.now();
            for (const step of cutSteps ?? []) {
                const durationMs = elapsedSinceIso(step.startedAt, atMs);
                const event: RunProvenanceEvent = {
                    type: "step_completed",
                    analysisId: row.analysisId,
                    runId,
                    stepId: step.stepId,
                    status: "canceled",
                    models: step.models,
                    atMs,
                };
                if (durationMs !== undefined) event.durationMs = durationMs;
                if (step.agentName !== null && step.promptHash !== null)
                    event.agent = { agentId: step.agentId, name: step.agentName, promptHash: step.promptHash };
                emitGuarded(event, session);
            }
            emitGuarded(
                {
                    type: "run_completed",
                    analysisId: row.analysisId,
                    runId,
                    status: end.status,
                    atMs,
                    durationMs: Math.max(0, atMs - Date.parse(row.startedAt)),
                },
                session,
            );
        }

        // Only the writer that won the row closes the charge and revokes. A refused
        // write left both to the body; a failed write left the row `running`, so a
        // second cancel converges the run. The flags of a refused write are true
        // because there is nothing for this cancel to converge. With a recorded run
        // end the body did both acts, and the flags are its results.
        let charge = recorded !== null ? recorded.closed : writeOutcome === "refused";
        let mandate = recorded !== null ? recorded.revoked : writeOutcome === "refused" || (writeOutcome === "failed" && row.mandateId === null);
        if (transitioned && recorded === null) {
            ({ charge, mandate } = atHost ?? (await endAtHost()));
        }

        // No transition means the run reached a terminal state on its own (or the
        // write failed) — report the row as it stands rather than claiming `canceled`.
        let finalStatus: RunStatus = recorded?.status ?? end.status;
        if (!transitioned) {
            const reread = unwrapOrThrow(await queryRun(pool, runId));
            finalStatus = reread?.status ?? end.status;
        }

        const converged = { steps: writeOutcome !== "failed", charge, mandate };
        return { result: { runId, workflowId, outcome: "canceled", finalStatus, converged }, wakes };
    };

    const workflowOf = async (runId: string): Promise<WorkflowStatus> => {
        const workflow = await (await dbosClientFor(pool, logger)).getWorkflow(runId);
        if (workflow === undefined) throw new Error(`the run ${runId} has no workflow`);
        return workflow;
    };
    const isActive = (workflow: WorkflowStatus): boolean => ACTIVE_STATUSES.some((active) => active === workflow.status);

    const runSessionOf = (workflow: WorkflowStatus): RunSession => RunInputSchema.parse(workflow.input)[0].runSession;

    const revokeUnder =
        (runId: string, session: AgentSession, reason: string): ExternalEnd["revoke"] =>
        (mandateId) =>
            deliverNotice(
                logger.with({ runId, mandateId }),
                "RunAuthorizer.revokeByMandateId",
                runAuthorizer.revokeByMandateId({ mandateId, auth: session.auth }, reason),
            );

    /** The end of a run that a person stopped or continued with a retry, under a session of that person. */
    const endByPerson = (runId: string, session: AgentSession): ExternalEnd => ({
        status: "canceled",
        reason: EXTERNAL_CANCEL_REASON,
        notice: STOPPED_NOTICE,
        charge: { kind: "canceled" },
        session,
        revoke: revokeUnder(runId, session, EXTERNAL_CANCEL_REASON),
    });

    /**
     * Close the charge and revoke the mandate of the paused run that the retry `retryId` continued, and give whether the
     * host did the two acts. The workflow of that end acts under the mandate of the retry, thus the cancel of the retry
     * does these acts before it revokes that mandate. That workflow can also be complete with an act refused, thus its
     * status does not matter. A host accepts each act again.
     */
    const endSourceOfRetry = async (retryId: string, session: AgentSession): Promise<{ readonly charge: boolean; readonly mandate: boolean }> => {
        const nothingOpen = { charge: true, mandate: true };
        if (session.scope.kind !== "analysis") return nothingOpen;
        const { analysisId } = session.scope;
        const retry = unwrapOrThrow(await queryRun(pool, retryId, { analysisId }));
        if (retry === null || retry.retriedFromRunId === null) return nothingOpen;
        const runId = retry.retriedFromRunId;
        // Only the retry of a paused run starts this workflow. Another run ended by itself, and owns its acts.
        if ((await (await dbosClientFor(pool, logger)).getWorkflow(runEndIdOf(runId))) === undefined) return nothingOpen;
        const source = unwrapOrThrow(await queryRun(pool, runId, { analysisId }));
        if (source === null) return nothingOpen;
        await cancelWorkOf(runId, true);
        const end = endByPerson(runId, session);
        const charge = await closeCharge(source, end);
        return { charge, mandate: source.mandateId === null || (await end.revoke(source.mandateId)) };
    };

    const endRetriedRun: EndRetriedRun = async (runId, retryId) => {
        const session = withoutRunFrame(runSessionOf(await workflowOf(retryId)));
        const {
            result: { converged },
            wakes,
        } = await endRun(runId, { ...endByPerson(runId, session), rowEnded: true });
        // Another attempt would do the acts that passed again, and a failed notice changes no outcome. No person reads the
        // result of this end, thus the log is the only place that names what is left.
        if (!(converged.steps && converged.charge && converged.mandate)) logger.error("the end of a retried run left work open", { runId, ...converged });
        return wakes;
    };

    return {
        async cancel(runId, session) {
            const source = await endSourceOfRetry(runId, session);
            const { result: canceled, wakes } = await endRun(runId, endByPerson(runId, session));
            await wakeThreads(wakes);
            const { steps, charge, mandate } = canceled.converged;
            return { ...canceled, converged: { steps, charge: charge && source.charge, mandate: mandate && source.mandate } };
        },
        endRetriedRun,
        async endDeadRun(runId, caller) {
            try {
                if (caller.scope.kind !== "analysis") return false;
                const row = unwrapOrThrow(await queryRun(pool, runId, { analysisId: caller.scope.analysisId }));
                if (row === null) return false;
                const workflow = await workflowOf(runId);
                if (isActive(workflow)) return false;
                logger.error("the workflow of a running run ended, thus the run ends", { runId, workflowStatus: workflow.status });
                const session = withoutRunFrame(caller);
                const {
                    result: { finalStatus, converged },
                    wakes,
                } = await endRun(runId, {
                    status: "failed",
                    reason: DEAD_RUN_REASON,
                    notice: DEAD_RUN_REASON,
                    charge: { kind: "error" },
                    session,
                    revoke: revokeUnder(runId, session, DEAD_RUN_REASON),
                    hostFirst: true,
                });
                await wakeThreads(wakes);
                if (!converged.steps) logger.error("the step rows of a run whose workflow ended did not settle", { runId });
                return finalStatus !== "running";
            } catch (err) {
                logger.error("a run whose workflow ended did not end", { runId, ...logger.errorFields(err) });
                return false;
            }
        },
    };
}

/** Count the outcome of each step that this writer ended. A step that never ran has no outcome. */
export function countEndedSteps(steps: readonly Pick<EndedStep, "agentId" | "status">[]): void {
    for (const { agentId, status } of steps) if (status !== "skipped") recordStepCompleted({ agentId, status });
}

/** End the run agent of a run that ends without it: its thread is free, its ask is gone, and an outcome that it gave stays. */
export function endRunAgent(pool: Querier, threadId: string, outcome: ExternalEnd["status"]): ResultAsync<unknown, DbError> {
    return tryMutation("runCanceler.endRunAgent", () =>
        pool.query(
            `UPDATE cortex_analysis_threads SET active_turn_id = NULL, active_turn_user_id = NULL, active_turn_claimed_at = NULL,
                    pending_ask_id = NULL, pending_ask_question = NULL, run_outcome = COALESCE(run_outcome, $2)
              WHERE thread_id = $1`,
            [threadId, outcome],
        ),
    );
}
