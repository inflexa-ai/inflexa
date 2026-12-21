/**
 * Retry a failed, partial, or canceled run directly with the same stored plan, with no model call.
 *
 * The new run is linked to the source run through `cortex_runs.retried_from_run_id`
 * and authorized under the caller's session (`RunAuthorizer.authorize`). Unlike
 * `approvePlan`, a retry appends no synthetic prose to the thread transcript, and
 * if an active run of the same plan already holds the slot it refuses with
 * `plan_already_running` without subscribing the caller's thread.
 */

import { ResultAsync, err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { scopeRefusal } from "../auth/scope.js";
import type { AgentSession, AuthContext, Identity } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { DbError } from "../lib/db-result.js";
import { createThreadStore } from "../memory/thread-store.js";
import { queryRun, type RunStatus } from "../state/index.js";
import { markRetryAttemptStarted, readRetryAttempt, type RetryAttemptRequest } from "../state/retry-attempts.js";
import { queryStepsByRun } from "../state/step-executions.js";
import type { MoveFileIndexToScope } from "../tasks/file-index-move.js";
import {
    isRetryableRunStatus,
    launchRetryPlanRun,
    type LaunchPlanRunDeps,
    type RetryAttemptReservationRefusal,
    type RetryLaunchRefusal,
} from "../tools/execute-analysis.js";

/** The deps of a direct run retry: the plan-launch deps and the scope-index mover. */
export type RetryRunDeps = LaunchPlanRunDeps & {
    /** The file index of the analysis of a launch follows the project of its scope. */
    readonly moveFileIndexToScope: MoveFileIndexToScope;
};

export type RetryRunInput = {
    readonly attemptId: string;
    readonly analysisId: string;
    readonly projectId: string;
    /** The failed, partial, or canceled run to retry. */
    readonly runId: string;
    /** Optional thread owned by the caller to subscribe to the new run's completion events. */
    readonly threadId?: string;
    readonly identity: Identity;
    readonly auth: AuthContext;
};

/** The newly started run linked to the source run. */
export type RunRetry = {
    readonly runId: string;
    readonly retriedFromRunId: string;
    readonly planId: string;
};

export type RetryRunRefusal =
    | RetryLaunchRefusal
    | RetryAttemptReservationRefusal
    | { readonly type: "run_has_no_plan"; readonly runId: string }
    | { readonly type: "plan_already_running"; readonly planId: string; readonly activeRunId: string };

const RETRY_PROVENANCE = { agentId: "run-retry", callPath: ["run-retry"] } as const;
const AttemptIdSchema = z.uuid();

function storeFailed(cause: DbError): Result<never, RetryRunRefusal> {
    return err({ type: "store_failed", cause });
}

async function resolveRetryThread(
    deps: RetryRunDeps,
    input: RetryRunInput,
    sourceRunThreadId: string | null,
): Promise<Result<string | undefined, RetryRunRefusal>> {
    const store = createThreadStore(deps.pool);
    if (input.threadId !== undefined) {
        const loaded = await store.getThread(input.threadId);
        if (loaded.isErr()) return storeFailed(loaded.error);
        const thread = loaded.value;
        if (thread === null || thread.analysisId !== input.analysisId) return err({ type: "thread_not_found" });
        if (thread.userId !== input.identity.user) return err({ type: "not_thread_owner" });
        return ok(thread.threadId);
    }
    if (sourceRunThreadId === null) return ok(undefined);
    const loaded = await store.getThread(sourceRunThreadId);
    if (loaded.isErr()) return storeFailed(loaded.error);
    const thread = loaded.value;
    // Never subscribe another user's private thread when `threadId` was omitted.
    if (thread === null || thread.analysisId !== input.analysisId || thread.userId !== input.identity.user) {
        return ok(undefined);
    }
    return ok(thread.threadId);
}

/**
 * The completed steps of a partial or canceled run, each mapped to the run that ran it. A failed run reuses nothing,
 * thus its retry runs the whole plan.
 */
async function reusedStepsOf(deps: RetryRunDeps, runId: string, status: RunStatus): Promise<Result<Record<string, string>, RetryRunRefusal>> {
    if (status === "failed") return ok({});
    const steps = await queryStepsByRun(deps.pool, runId);
    if (steps.isErr()) return storeFailed(steps.error);
    return ok(Object.fromEntries(steps.value.filter((step) => step.status === "completed").map((step) => [step.stepId, step.reusedFromRunId ?? runId])));
}

async function retryAttempt(deps: RetryRunDeps, input: RetryRunInput, request: RetryAttemptRequest): Promise<Result<RunRetry, RetryRunRefusal>> {
    const { analysisId, projectId, runId } = input;
    const session: AgentSession = {
        identity: input.identity,
        auth: input.auth,
        scope: { kind: "analysis", analysisId, projectId },
        provenance: RETRY_PROVENANCE,
    };
    const attempt = await readRetryAttempt(deps.pool, request);
    if (attempt.isErr()) return storeFailed(attempt.error);
    if (attempt.value.type === "conflict") return err({ type: "retry_attempt_conflict" });
    if (attempt.value.type === "pending") return err({ type: "retry_attempt_pending" });
    // The saved binding already matched the caller and the request, thus a replay needs no live thread. A replay
    // writes nothing: a file-index move under the project of an old request could undo a later move.
    if (attempt.value.type === "started") {
        return ok({ runId: attempt.value.runId, retriedFromRunId: runId, planId: attempt.value.planId });
    }
    const reserved = attempt.value.type === "reserved" ? attempt.value : undefined;

    const loadedRun = await queryRun(deps.pool, runId);
    if (loadedRun.isErr()) return storeFailed(loadedRun.error);
    const sourceRun = loadedRun.value;
    if (sourceRun === null || sourceRun.analysisId !== analysisId) {
        return err({ type: "run_not_found", runId });
    }
    if (!isRetryableRunStatus(sourceRun.status)) {
        return err({ type: "run_not_failed", runId, status: sourceRun.status });
    }
    if (sourceRun.planId === null) {
        return err({ type: "run_has_no_plan", runId });
    }

    const reused = await reusedStepsOf(deps, sourceRun.runId, sourceRun.status);
    if (reused.isErr()) return err(reused.error);

    // A reserved run keeps the thread of its first reservation.
    let threadId: string | undefined;
    if (reserved === undefined) {
        const resolvedThread = await resolveRetryThread(deps, input, sourceRun.threadId);
        if (resolvedThread.isErr()) return err(resolvedThread.error);
        threadId = resolvedThread.value;
    }

    const launched = await launchRetryPlanRun(deps, {
        session: { ...session, scope: { kind: "analysis", analysisId, projectId, threadId } },
        planId: sourceRun.planId,
        retriedFromRunId: runId,
        reusedStepRunById: reused.value,
        runId: reserved?.runId,
        retryAttempt: request,
    });
    if (launched.isErr()) return err(launched.error);
    if (!launched.value.started) {
        return err({ type: "plan_already_running", planId: sourceRun.planId, activeRunId: launched.value.runId });
    }
    const accepted = { runId: launched.value.runId, retriedFromRunId: runId, planId: sourceRun.planId };
    if (launched.value.dispatch === false) return ok(accepted);

    const logger = (deps.logger ?? createNoopLogger()).named("retry-run");
    const started = await markRetryAttemptStarted(deps.pool, launched.value.runId);
    if (started.isErr()) {
        logger.warn("retry start was not recorded", { runId: launched.value.runId, ...logger.errorFields(started.error) });
    }
    // Move legacy file-index rows only after caller authorization and run launch succeed.
    try {
        await deps.moveFileIndexToScope(session);
    } catch (cause) {
        logger.warn("file index move after run retry failed", { analysisId, runId: launched.value.runId, ...logger.errorFields(cause) });
    }

    return ok(accepted);
}

async function retry(deps: RetryRunDeps, input: RetryRunInput): Promise<Result<RunRetry, RetryRunRefusal>> {
    try {
        const { analysisId, projectId, runId } = input;
        const scope = {
            kind: "analysis" as const,
            analysisId,
            projectId,
            threadId: input.threadId,
        };
        const scopeError = scopeRefusal(scope);
        if (scopeError !== undefined) return err({ type: "scope_refused", reason: scopeError });

        const attemptId = AttemptIdSchema.safeParse(input.attemptId);
        if (!attemptId.success) return err({ type: "scope_refused", reason: "attemptId must be a UUID" });
        return await retryAttempt(deps, input, {
            attemptId: attemptId.data.toLowerCase(),
            analysisId,
            projectId,
            sourceRunId: runId,
            userId: input.identity.user,
            orgId: input.identity.org,
            requestedThreadId: input.threadId ?? null,
        });
    } catch (cause) {
        return err({ type: "store_failed", cause });
    }
}

/**
 * Retry the run `runId` under `analysisId` with the same plan and the caller's authorization. A partial or canceled run
 * continues from its steps that did not complete.
 */
export function retryRun(deps: RetryRunDeps, input: RetryRunInput): ResultAsync<RunRetry, RetryRunRefusal> {
    return new ResultAsync(retry(deps, input));
}
