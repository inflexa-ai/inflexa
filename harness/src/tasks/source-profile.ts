/**
 * The data profile of a source (source-data-profile spec): one profile for each source, over the staged files of that
 * source, under a source scope. The body is the body of the analysis profile, with the parts of a source: the ledger
 * `cortex_source_profiles`, the scan of `/project/{sourceId}`, the tree of the profile at `{root of the source}/profile`,
 * no inbox item and no settle notice, and no wait for a person.
 *
 * A trigger repeats two writes until one of them changes the row: it sets the request flag of a running profile, or it
 * claims the row and starts a workflow. The terminal write of a profile gives back the flag that it cleared, and a set
 * flag starts the next attempt, which takes over the run session. Thus a change during a profile is not lost.
 */

import { createHash, randomUUID } from "node:crypto";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { err, errAsync, ok, Result, ResultAsync } from "neverthrow";

import { scopeRefusal } from "../auth/scope.js";
import type { AuthContext, RunSession, SourceScope } from "../auth/types.js";
import { DATA_PROFILE_RUN_LITERAL } from "../contracts/data-profile.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import type { RunLauncher } from "../execution/run-launcher.js";
import type { StagedInputSummary } from "../execution/staged-input.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable, DbError } from "../lib/db-result.js";
import { passGate, type GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { elapsedSinceIso, recordRunCompleted } from "../lib/metrics.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { Querier } from "../state/db.js";
import { clearPausesOfWork } from "../state/paused-work.js";
import { summarizeSourceFiles, type SourceFilesSummary } from "../state/source-files.js";
import {
    claimSourceProfile,
    completeEmptySourceProfile,
    completeSourceProfile,
    deleteSourceProfiles,
    failSourceProfile,
    readSourceProfiles,
    reclaimSourceProfile,
    reconcileOrphanedSourceProfiles,
    requestSourceProfile,
} from "../state/source-profiles.js";
import { resolveProjectViewOf, type ResolveProjectView } from "../workspace/project-view.js";
import { PROJECT_ROOT, resolveSessionRoot } from "../workspace/read-access.js";
import {
    DATA_PROFILE_AGENT_ID,
    DATA_PROFILE_STEP_LITERAL,
    indexProfile,
    profileFailureReason,
    profileRevoke,
    runProfileBody,
    type DataProfileDeps,
    type ProfileSubject,
} from "./data-profile.js";

/** The name of the workflow of a source profile. */
export const SOURCE_PROFILE_WORKFLOW = "source-profile";

/** The DBOS id of one attempt of the profile of a source. Each attempt has its own id, and the row names it. */
export function sourceProfileWorkflowId(sourceId: string, nonce: string): string {
    return `sourceprofile:${sourceId}:${nonce}`;
}

/**
 * The DBOS id of the attempt that follows the attempt `endedBy`. It is a function of that attempt alone, thus a step of
 * DBOS that runs again after its claim committed names the same next attempt, and the next attempt starts once.
 */
export function nextSourceProfileWorkflowId(sourceId: string, endedBy: string): string {
    return sourceProfileWorkflowId(sourceId, createHash("sha256").update(endedBy).digest("hex").slice(0, 32));
}

/** Workflow input. JSON-serializable: DBOS persists it as the input row of the workflow. */
export type SourceProfileWorkflowInput = {
    readonly sourceId: string;
    /** The run session of the source scope, from the run authorizer at the trigger. The body never mints. */
    readonly runSession: RunSession;
    /** The summary of the records of the staged files of the source at the claim. */
    readonly inputSummary: StagedInputSummary;
};

/** The construction-time deps of the body of a source profile. */
export type SourceProfileDeps = Omit<DataProfileDeps, "profileItems" | "notifyDataProfileSettled"> & {
    /** The view of the source scope gives the root of the source. */
    readonly resolveProjectView: ResolveProjectView;
    /** Starts the next attempt of a profile whose source changed during the attempt. */
    readonly runLauncher: RunLauncher;
};

/** The deps of the body, with the registered workflow that a next attempt starts. */
export type SourceProfileBodyDeps = SourceProfileDeps & {
    readonly workflow: (input: SourceProfileWorkflowInput) => Promise<void>;
};

/** Register the workflow of a source profile with DBOS, and give the callable that a trigger starts. */
export function registerSourceProfileWorkflow(deps: SourceProfileDeps): (input: SourceProfileWorkflowInput) => Promise<void> {
    const workflow: (input: SourceProfileWorkflowInput) => Promise<void> = DBOS.registerWorkflow(
        (input: SourceProfileWorkflowInput) => runSourceProfileBody(input, { ...deps, workflow }),
        {
            name: SOURCE_PROFILE_WORKFLOW,
        },
    );
    return workflow;
}

/** The body of one attempt of the profile of a source. It runs inside its own workflow, whose id the row names. */
export async function runSourceProfileBody(input: SourceProfileWorkflowInput, deps: SourceProfileBodyDeps): Promise<void> {
    const logger = (deps.logger ?? createNoopLogger()).named("source-profile").with({ sourceId: input.sourceId });
    await runProfileBody(sourceSubject(input, deps, logger), input, deps, logger);
}

function sourceSubject(input: SourceProfileWorkflowInput, deps: SourceProfileBodyDeps, logger: Logger): ProfileSubject {
    const { sourceId, runSession } = input;
    const workflowId = DBOS.workflowID;
    if (workflowId === undefined) throw new Error("the profile of a source runs inside its workflow, because its row names the workflow");
    const revoke = profileRevoke(deps, runSession, logger);

    return {
        ownId: sourceId,
        seedFrame: { sourceId },
        scanRoot: `${PROJECT_ROOT}/${sourceId}`,
        pauseOwner: { sourceId },
        resumable: false,
        emptySummary: "The source has no staged files.",
        workspaceRoot: () =>
            resolveSessionRoot({ resolveWorkspaceRoot: deps.resolveWorkspaceRoot, resolveProjectView: deps.resolveProjectView, logger }, runSession),
        leaseRoot: (workspaceRoot) => workspaceRoot,
        prior: async () => unwrapOrThrow(await readSourceProfiles(deps.pool, [sourceId]))[0]?.result ?? null,
        index: async (profile) => {
            await indexProfile({ deps, owner: { kind: "source", sourceId }, root: `${PROJECT_ROOT}/${sourceId}`, session: runSession, profile, logger });
        },
        settle: async (end) => {
            // A step, thus a recovery after the step reads the flag that the write cleared, and starts the next attempt.
            // A recovery in the window between the commit of the write and the record of the step runs the write again,
            // and the row gives the outcome that the first run kept on it.
            const write = await DBOS.runStep(
                async () => {
                    const written =
                        end.status === "completed"
                            ? unwrapOrThrow(await completeSourceProfile(deps.pool, sourceId, workflowId, end.record ?? null))
                            : unwrapOrThrow(await failSourceProfile(deps.pool, sourceId, workflowId, end.reason));
                    if (written.stamped) recordRunCompleted({ workflow: "data_profile", status: end.status, durationMs: elapsedSinceIso(written.startedAt) });
                    return written;
                },
                { name: "source-profile.settle" },
            );
            const reason = end.status === "completed" ? "data-profile-completed" : "data-profile-failed";
            if (!write.stamped) {
                logger.warn("terminal write skipped: the row is not running under this attempt", { write: end.status });
                await revoke(reason);
                return;
            }
            if (write.requested && (await startNextAttempt(input, workflowId, deps, logger))) return;
            await revoke(reason);
        },
    };
}

/**
 * Start the next attempt of a source whose staged files changed during this attempt. The next attempt takes over the
 * run session. `false`: no attempt started, because a trigger claimed the row, a removal deleted it, or the start
 * failed. This attempt then revokes its session. The claim names the attempt `endedBy`, which ended the row, and the
 * id of the next attempt comes from `endedBy`: a step that DBOS runs again after its claim committed claims the same
 * row for the same id.
 */
async function startNextAttempt(input: SourceProfileWorkflowInput, endedBy: string, deps: SourceProfileBodyDeps, logger: Logger): Promise<boolean> {
    const { sourceId } = input;
    const next = await DBOS.runStep(
        async () => {
            const workflowId = nextSourceProfileWorkflowId(sourceId, endedBy);
            const summary = unwrapOrThrow(await summarizeSourceFiles(deps.pool, sourceId));
            const claimed = unwrapOrThrow(await reclaimSourceProfile(deps.pool, sourceId, workflowId, endedBy));
            return claimed ? { workflowId, inputSummary: inputSummaryOf(summary) } : null;
        },
        { name: "source-profile.next" },
    );
    if (next === null) {
        logger.info("no next attempt: a trigger started a profile, or a removal deleted the row");
        return false;
    }
    const started = await ResultAsync.fromPromise(
        deps.runLauncher.launch(deps.workflow, { workflowId: next.workflowId }, { sourceId, runSession: input.runSession, inputSummary: next.inputSummary }),
        (cause) => cause,
    );
    if (started.isOk()) {
        logger.info("the next attempt of the profile started", { nextWorkflowId: next.workflowId });
        return true;
    }
    logger.error("the next attempt of the profile did not start", { nextWorkflowId: next.workflowId, ...logger.errorFields(started.error) });
    await DBOS.runStep(async () => unwrapOrThrow(await failSourceProfile(deps.pool, sourceId, next.workflowId, profileFailureReason(started.error))), {
        name: "source-profile.next-failed",
    });
    return false;
}

function inputSummaryOf(summary: SourceFilesSummary): StagedInputSummary {
    return { count: summary.count, totalBytes: summary.totalBytes, signature: { count: summary.count, digest: summary.digest } };
}

/**
 * What a trigger did:
 * - `started`: the trigger claimed the row, and the workflow of a profile runs.
 * - `requested`: a profile runs, and the trigger set its request flag, thus that profile starts one more attempt.
 * - `completed`: the source has no staged file, and its row is completed with no result and no workflow.
 */
export type SourceProfileTrigger = "started" | "requested" | "completed";

/**
 * Why a trigger started nothing. A gate refusal comes before any row changes: the scope holds a refused id, the run
 * authorizer refused, or the view of the source scope does not hold the source.
 */
export type SourceProfileTriggerRefusal =
    | GateRefusal
    | { readonly kind: "store_failed"; readonly cause: DbError }
    /** The workflow of the claimed profile did not start. The trigger failed the row that it claimed. */
    | { readonly kind: "launch_failed"; readonly cause: unknown };

export type SourceProfileTriggerDeps = {
    readonly logger?: Logger;
    readonly pool: Querier & Connectable;
    readonly runAuthorizer: RunAuthorizer;
    readonly runLauncher: RunLauncher;
    readonly resolveProjectView: ResolveProjectView;
    readonly workflow: (input: SourceProfileWorkflowInput) => Promise<void>;
};

export type SourceProfileTriggerParams = {
    /** The auth of the background work of the embedder for the source. The run authorizer makes the run session from it. */
    readonly auth: AuthContext;
    readonly sourceId: string;
};

/**
 * Trigger the profile of a source after a change of its staged files (contract H2). The view of the source scope must
 * hold the source before any row changes, thus the harness makes no row and no tree for a source that the embedder
 * does not hold. The trigger runs the orphan reconcile of the row of the source first.
 */
export function triggerSourceProfile(
    deps: SourceProfileTriggerDeps,
    params: SourceProfileTriggerParams,
): ResultAsync<SourceProfileTrigger, SourceProfileTriggerRefusal> {
    return new ResultAsync(authorizeAndTrigger(deps, params));
}

function viewRefusal(reason: string): GateRefusal {
    return { kind: "failed", gate: "resolveProjectView", reason, transient: false };
}

async function authorizeAndTrigger(
    deps: SourceProfileTriggerDeps,
    params: SourceProfileTriggerParams,
): Promise<Result<SourceProfileTrigger, SourceProfileTriggerRefusal>> {
    const { sourceId } = params;
    const logger = (deps.logger ?? createNoopLogger()).named("source-profile").with({ sourceId });
    const scope: SourceScope = { kind: "source", sourceId };
    const refused = scopeRefusal(scope);
    if (refused !== undefined) return err(viewRefusal(refused));

    const authorized = await passGate(
        "RunAuthorizer.authorize",
        deps.runAuthorizer.authorize({
            auth: params.auth,
            scope,
            provenance: { agentId: DATA_PROFILE_AGENT_ID, callPath: [DATA_PROFILE_AGENT_ID] },
            frame: { runId: DATA_PROFILE_RUN_LITERAL, stepId: DATA_PROFILE_STEP_LITERAL },
        }),
    );
    if (authorized.isErr()) return err(authorized.error);
    const runSession = authorized.value;
    const revoke = profileRevoke(deps, runSession, logger);

    const view = await resolveProjectViewOf(deps.resolveProjectView, runSession, undefined, logger);
    const held = view.isOk() && view.value.project?.sources.some((source) => source.sourceId === sourceId) === true;
    if (!held) {
        logger.warn("the view of the source scope does not hold the source", { failure: view.isErr() ? view.error.kind : "not_held" });
        await revoke("data-profile-refused");
        return err(viewRefusal(view.isErr() ? "the view of the source scope could not be resolved" : "the embedder holds no staged files of the source"));
    }

    const triggered = await claimOrRequest(deps, sourceId, runSession, logger);
    // A started profile holds the run session until its end. Each other outcome uses none.
    if (!triggered.isOk() || triggered.value !== "started") await revoke("data-profile-not-started");
    return triggered;
}

async function claimOrRequest(
    deps: SourceProfileTriggerDeps,
    sourceId: string,
    runSession: RunSession,
    logger: Logger,
): Promise<Result<SourceProfileTrigger, SourceProfileTriggerRefusal>> {
    const storeFailed = (cause: DbError): Result<never, SourceProfileTriggerRefusal> => err({ kind: "store_failed", cause });
    const reconciled = await reconcileOrphanedSourceProfiles(deps.pool, sourceId);
    if (reconciled.isErr()) return storeFailed(reconciled.error);
    if (reconciled.value.length > 0) logger.warn("the profile of the source had no live workflow, and its row failed");

    // Each pass changes a row, or a concurrent trigger or terminal write changed it between the two writes.
    for (;;) {
        const requested = await requestSourceProfile(deps.pool, sourceId);
        if (requested.isErr()) return storeFailed(requested.error);
        if (requested.value) return ok("requested");

        const summary = await summarizeSourceFiles(deps.pool, sourceId);
        if (summary.isErr()) return storeFailed(summary.error);
        if (summary.value.count === 0) {
            const completed = await completeEmptySourceProfile(deps.pool, sourceId);
            if (completed.isErr()) return storeFailed(completed.error);
            if (!completed.value) continue;
            return ok("completed");
        }

        const workflowId = sourceProfileWorkflowId(sourceId, randomUUID());
        const claimed = await claimSourceProfile(deps.pool, sourceId, workflowId);
        if (claimed.isErr()) return storeFailed(claimed.error);
        if (!claimed.value) continue;

        const started = await ResultAsync.fromPromise(
            deps.runLauncher.launch(deps.workflow, { workflowId }, { sourceId, runSession, inputSummary: inputSummaryOf(summary.value) }),
            (cause) => cause,
        );
        if (started.isOk()) return ok("started");
        logger.error("the workflow of the profile did not start", { workflowId, ...logger.errorFields(started.error) });
        const failed = await failSourceProfile(deps.pool, sourceId, workflowId, profileFailureReason(started.error));
        if (failed.isErr()) logger.error("the row of a profile that did not start did not fail", { workflowId, op: failed.error.op });
        return err({ kind: "launch_failed", cause: started.error });
    }
}

export type SourceProfileRemovalDeps = {
    readonly pool: Querier;
    readonly logger?: Logger;
    /** Ends the sandbox leases of the cancelled workflow at once. Absent: the owner test of each lease ends it. */
    readonly releaseLeasesOf?: (workflowIds: readonly string[]) => Promise<void>;
};

/** The most source ids that one call of {@link removeSourceProfiles} takes. */
export const SOURCE_PROFILE_REMOVAL_MAX_IDS = 500;

/** How many running profiles one removal cancels at one time. */
const REMOVAL_CANCEL_WIDTH = 8;

/** Why {@link removeSourceProfiles} removed nothing or stopped: more ids than {@link SOURCE_PROFILE_REMOVAL_MAX_IDS}, or the store. */
export type SourceProfileRemovalRefusal = { readonly kind: "invalid"; readonly reason: string } | { readonly kind: "store_failed"; readonly cause: DbError };

/**
 * Remove the profiles of the sources that the embedder deletes (contract H2), at most
 * {@link SOURCE_PROFILE_REMOVAL_MAX_IDS} in one call. First cancel the workflow of each running profile, the same as
 * the stop of an analysis profile, {@link REMOVAL_CANCEL_WIDTH} at one time. Then delete the rows of the profiles with
 * one statement. The rows of the sources in the file index reference those rows with `ON DELETE CASCADE`, thus the
 * same statement deletes them, and a replace of the index that a cancel did not stop writes no row after it: the page
 * of a replace needs the profile row of its source. The cancelled body revokes its run session on its way out, and a
 * late next attempt claims no row, because a removed row is gone. A failed cancel stops the removal before the delete,
 * thus the embedder can call it again with the same ids.
 */
export function removeSourceProfiles(
    deps: SourceProfileRemovalDeps,
    params: { readonly sourceIds: readonly string[] },
): ResultAsync<void, SourceProfileRemovalRefusal> {
    const sourceIds = [...new Set(params.sourceIds)];
    if (sourceIds.length > SOURCE_PROFILE_REMOVAL_MAX_IDS) {
        return errAsync({ kind: "invalid", reason: `a removal names more than ${SOURCE_PROFILE_REMOVAL_MAX_IDS} sources` });
    }
    const logger = (deps.logger ?? createNoopLogger()).named("source-profile");
    return readSourceProfiles(deps.pool, sourceIds)
        .andThen((rows) => {
            const cancels = rows.flatMap(({ sourceId, status, workflowId }) =>
                status === "running" && workflowId !== null ? [() => cancelProfile(deps, workflowId, logger.with({ sourceId }))] : [],
            );
            return ResultAsync.fromSafePromise(allWithConcurrency(cancels, REMOVAL_CANCEL_WIDTH));
        })
        .andThen((cancelled) => Result.combine(cancelled))
        .andThen(() => deleteSourceProfiles(deps.pool, sourceIds))
        .map(() => undefined)
        .mapErr((cause): SourceProfileRemovalRefusal => ({ kind: "store_failed", cause }));
}

function cancelProfile(deps: SourceProfileRemovalDeps, workflowId: string, logger: Logger): ResultAsync<void, DbError> {
    return ResultAsync.fromPromise(DBOS.cancelWorkflow(workflowId), (cause): DbError => ({ type: "mutation_failed", op: "sourceProfiles.cancel", cause }))
        .andThen(() => clearPausesOfWork(deps.pool, workflowId))
        .andThen(() =>
            ResultAsync.fromSafePromise(
                (deps.releaseLeasesOf?.([workflowId]) ?? Promise.resolve()).catch((failure: unknown) => {
                    logger.error("the sandbox lease of a removed profile did not end", { workflowId, ...logger.errorFields(failure) });
                }),
            ),
        );
}

/** Fail each running source profile whose workflow ended, or never started. An embedder runs it after the recovery of DBOS. */
export function reconcileSourceProfiles(pool: Querier): ResultAsync<string[], DbError> {
    return reconcileOrphanedSourceProfiles(pool);
}
