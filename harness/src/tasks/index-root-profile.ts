/**
 * The data profile of an index root (index-root-data-profile spec): one profile for each index root, over the staged
 * files of that index root, under an index root scope. The body is the body of the analysis profile, with the parts of
 * an index root: the ledger `cortex_index_root_profiles`, the scan of `/project/{indexRootId}`, the tree of the profile
 * at `{root of the index root}/profile`, no inbox item and no settle notice, and no wait for a person.
 *
 * A trigger repeats two writes until one of them changes the row: it sets the request flag of a running profile, or it
 * claims the row and starts a workflow. The terminal write of a profile gives back the flag that it cleared, and a set
 * flag starts the next attempt, which takes over the run session. Thus a change during a profile is not lost.
 */

import { createHash, randomUUID } from "node:crypto";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { err, errAsync, ok, okAsync, Result, ResultAsync } from "neverthrow";

import { scopeRefusal } from "../auth/scope.js";
import type { AuthContext, IndexRootScope, RunSession } from "../auth/types.js";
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
import { clearPausesOfWorks } from "../state/paused-work.js";
import { summarizeIndexRootFiles, type IndexRootFilesSummary } from "../state/index-root-files.js";
import {
    claimIndexRootProfile,
    completeEmptyIndexRootProfile,
    completeIndexRootProfile,
    deleteIndexRootProfiles,
    failIndexRootProfile,
    readIndexRootProfiles,
    reclaimIndexRootProfile,
    reconcileOrphanedIndexRootProfiles,
    requestIndexRootProfile,
} from "../state/index-root-profiles.js";
import { resolveProjectViewOf, type ResolveProjectView, type ViewSession } from "../workspace/project-view.js";
import { resolveSessionRoot } from "../workspace/disk-roots.js";
import { PROJECT_ROOT } from "../workspace/read-access.js";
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

/** The name of the workflow of an index root profile. */
export const INDEX_ROOT_PROFILE_WORKFLOW = "index-root-profile";

/** The DBOS id of one attempt of the profile of an index root. Each attempt has its own id, and the row names it. */
export function indexRootProfileWorkflowId(indexRootId: string, nonce: string): string {
    return `indexrootprofile:${indexRootId}:${nonce}`;
}

/**
 * The DBOS id of the attempt that follows the attempt `endedBy`. It is a function of that attempt alone, thus a step of
 * DBOS that runs again after its claim committed names the same next attempt, and the next attempt starts once.
 */
export function nextIndexRootProfileWorkflowId(indexRootId: string, endedBy: string): string {
    return indexRootProfileWorkflowId(indexRootId, createHash("sha256").update(endedBy).digest("hex").slice(0, 32));
}

/** Workflow input. JSON-serializable: DBOS persists it as the input row of the workflow. */
export type IndexRootProfileWorkflowInput = {
    readonly indexRootId: string;
    /** The run session of the index root scope, from the run authorizer at the trigger. The body never mints. */
    readonly runSession: RunSession;
    /** The summary of the records of the staged files of the index root at the claim. */
    readonly inputSummary: StagedInputSummary;
};

/** The construction-time deps of the body of an index root profile. */
export type IndexRootProfileDeps = Omit<DataProfileDeps, "profileItems" | "notifyDataProfileSettled"> & {
    /** The view of the index root scope gives the root of the index root. */
    readonly resolveProjectView: ResolveProjectView;
    /** Starts the next attempt of a profile during which a trigger set the request flag. */
    readonly runLauncher: RunLauncher;
};

/** The deps of the body, with the registered workflow that a next attempt starts. */
export type IndexRootProfileBodyDeps = IndexRootProfileDeps & {
    readonly workflow: (input: IndexRootProfileWorkflowInput) => Promise<void>;
};

/** Register the workflow of an index root profile with DBOS, and give the callable that a trigger starts. */
export function registerIndexRootProfileWorkflow(deps: IndexRootProfileDeps): (input: IndexRootProfileWorkflowInput) => Promise<void> {
    const workflow: (input: IndexRootProfileWorkflowInput) => Promise<void> = DBOS.registerWorkflow(
        (input: IndexRootProfileWorkflowInput) => runIndexRootProfileBody(input, { ...deps, workflow }),
        {
            name: INDEX_ROOT_PROFILE_WORKFLOW,
        },
    );
    return workflow;
}

/** The body of one attempt of the profile of an index root. It runs inside its own workflow, whose id the row names. */
export async function runIndexRootProfileBody(input: IndexRootProfileWorkflowInput, deps: IndexRootProfileBodyDeps): Promise<void> {
    const logger = (deps.logger ?? createNoopLogger()).named("index-root-profile").with({ indexRootId: input.indexRootId });
    await runProfileBody(indexRootSubject(input, deps, logger), input, deps, logger);
}

function indexRootSubject(input: IndexRootProfileWorkflowInput, deps: IndexRootProfileBodyDeps, logger: Logger): ProfileSubject {
    const { indexRootId, runSession } = input;
    const workflowId = DBOS.workflowID;
    if (workflowId === undefined) throw new Error("the profile of an index root runs inside its workflow, because its row names the workflow");
    const revoke = profileRevoke(deps, runSession, logger);

    return {
        ownId: indexRootId,
        seedFrame: { indexRootId },
        scanRoot: `${PROJECT_ROOT}/${indexRootId}`,
        pauseOwner: { indexRootId },
        resumable: false,
        emptySummary: "The index root has no staged files.",
        workspaceRoot: () =>
            resolveSessionRoot({ resolveWorkspaceRoot: deps.resolveWorkspaceRoot, resolveProjectView: deps.resolveProjectView, logger }, runSession),
        leaseRoot: (workspaceRoot) => workspaceRoot,
        prior: async () => unwrapOrThrow(await readIndexRootProfiles(deps.pool, [indexRootId]))[0]?.result ?? null,
        index: async (profile) => {
            await indexProfile({
                deps,
                owner: { kind: "index_root", indexRootId },
                root: `${PROJECT_ROOT}/${indexRootId}`,
                session: runSession,
                profile,
                logger,
            });
        },
        settle: async (end) => {
            // A step, thus a recovery after the step reads the flag that the write cleared, and starts the next attempt.
            // A recovery in the window between the commit of the write and the record of the step runs the write again,
            // and the row gives the outcome that the first run kept on it.
            const write = await DBOS.runStep(
                async () => {
                    const written =
                        end.status === "completed"
                            ? unwrapOrThrow(await completeIndexRootProfile(deps.pool, indexRootId, workflowId, end.record ?? null))
                            : unwrapOrThrow(await failIndexRootProfile(deps.pool, indexRootId, workflowId, end.reason));
                    if (written.stamped) recordRunCompleted({ workflow: "data_profile", status: end.status, durationMs: elapsedSinceIso(written.startedAt) });
                    return written;
                },
                { name: "index-root-profile.settle" },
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
 * Start the next attempt of an index root whose request flag a trigger set during this attempt. The next attempt takes over
 * the run session. `false`: no attempt started, because a trigger claimed the row, a removal deleted it, or the start
 * failed. This attempt then revokes its session. The claim names the attempt `endedBy`, which ended the row, and the
 * id of the next attempt comes from `endedBy`: a step that DBOS runs again after its claim committed claims the same
 * row for the same id.
 */
async function startNextAttempt(input: IndexRootProfileWorkflowInput, endedBy: string, deps: IndexRootProfileBodyDeps, logger: Logger): Promise<boolean> {
    const { indexRootId } = input;
    const next = await DBOS.runStep(
        async () => {
            const workflowId = nextIndexRootProfileWorkflowId(indexRootId, endedBy);
            const summary = unwrapOrThrow(await summarizeIndexRootFiles(deps.pool, indexRootId));
            const claimed = unwrapOrThrow(await reclaimIndexRootProfile(deps.pool, indexRootId, workflowId, endedBy));
            return claimed ? { workflowId, inputSummary: inputSummaryOf(summary) } : null;
        },
        { name: "index-root-profile.next" },
    );
    if (next === null) {
        logger.info("no next attempt: a trigger started a profile, or a removal deleted the row");
        return false;
    }
    const started = await ResultAsync.fromPromise(
        deps.runLauncher.launch(deps.workflow, { workflowId: next.workflowId }, { indexRootId, runSession: input.runSession, inputSummary: next.inputSummary }),
        (cause) => cause,
    );
    if (started.isOk()) {
        logger.info("the next attempt of the profile started", { nextWorkflowId: next.workflowId });
        return true;
    }
    logger.error("the next attempt of the profile did not start", { nextWorkflowId: next.workflowId, ...logger.errorFields(started.error) });
    await DBOS.runStep(async () => unwrapOrThrow(await failIndexRootProfile(deps.pool, indexRootId, next.workflowId, profileFailureReason(started.error))), {
        name: "index-root-profile.next-failed",
    });
    return false;
}

function inputSummaryOf(summary: IndexRootFilesSummary): StagedInputSummary {
    return { count: summary.count, totalBytes: summary.totalBytes, signature: { count: summary.count, digest: summary.digest } };
}

/**
 * What a trigger did:
 * - `started`: the trigger claimed the row, and the workflow of a profile runs.
 * - `requested`: a profile runs, and the trigger set its request flag, thus that profile starts one more attempt.
 * - `completed`: the index root has no staged file, and its row is completed with no result and no workflow.
 */
export type IndexRootProfileTrigger = "started" | "requested" | "completed";

/**
 * Why a trigger started nothing. A gate refusal comes before any row changes: the scope holds a refused id, the run
 * authorizer refused, or the view of the index root scope does not hold the index root.
 */
export type IndexRootProfileTriggerRefusal =
    | GateRefusal
    | { readonly kind: "store_failed"; readonly cause: DbError }
    /** The workflow of the claimed profile did not start. The trigger failed the row that it claimed. */
    | { readonly kind: "launch_failed"; readonly cause: unknown };

export type IndexRootProfileTriggerDeps = {
    readonly logger?: Logger;
    readonly pool: Querier & Connectable;
    readonly runAuthorizer: RunAuthorizer;
    readonly runLauncher: RunLauncher;
    readonly resolveProjectView: ResolveProjectView;
    readonly workflow: (input: IndexRootProfileWorkflowInput) => Promise<void>;
};

export type IndexRootProfileTriggerParams = {
    /** The auth of the background work of the embedder for the index root. The run authorizer makes the run session from it. */
    readonly auth: AuthContext;
    readonly indexRootId: string;
};

/**
 * Trigger the profile of an index root whose files a model did not describe yet (contract H2). The embedder selects the moment. The view of the index root
 * scope must hold the index root before any row changes, thus the harness makes no row and no tree for an index root
 * that the embedder does not hold. The trigger runs the orphan reconcile of the row of the index root first.
 */
export function triggerIndexRootProfile(
    deps: IndexRootProfileTriggerDeps,
    params: IndexRootProfileTriggerParams,
): ResultAsync<IndexRootProfileTrigger, IndexRootProfileTriggerRefusal> {
    return new ResultAsync(authorizeAndTrigger(deps, params));
}

function viewRefusal(reason: string): GateRefusal {
    return { kind: "failed", gate: "resolveProjectView", reason, transient: false };
}

/** The refusal of an index root that the view of its own scope does not hold. */
export async function heldIndexRoot(
    resolveProjectView: ResolveProjectView,
    session: ViewSession,
    indexRootId: string,
    logger: Logger,
): Promise<Result<void, GateRefusal>> {
    const view = await resolveProjectViewOf(resolveProjectView, session, undefined, logger);
    if (view.isOk() && view.value.project.indexRoots.some((indexRoot) => indexRoot.indexRootId === indexRootId)) return ok(undefined);
    logger.warn("the view of the index root scope does not hold the index root", { failure: view.isErr() ? view.error.kind : "not_held" });
    return err(viewRefusal(view.isErr() ? "the view of the index root scope could not be resolved" : "the embedder holds no staged files of the index root"));
}

async function authorizeAndTrigger(
    deps: IndexRootProfileTriggerDeps,
    params: IndexRootProfileTriggerParams,
): Promise<Result<IndexRootProfileTrigger, IndexRootProfileTriggerRefusal>> {
    const { indexRootId } = params;
    const logger = (deps.logger ?? createNoopLogger()).named("index-root-profile").with({ indexRootId });
    const scope: IndexRootScope = { kind: "index_root", indexRootId };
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
    const { runSession } = authorized.value;
    const revoke = profileRevoke(deps, runSession, logger);

    const held = await heldIndexRoot(deps.resolveProjectView, runSession, indexRootId, logger);
    if (held.isErr()) {
        await revoke("data-profile-refused");
        return err(held.error);
    }

    const triggered = await claimOrRequest(deps, indexRootId, runSession, logger);
    // A started profile holds the run session until its end. Each other outcome uses none.
    if (!triggered.isOk() || triggered.value !== "started") await revoke("data-profile-not-started");
    return triggered;
}

async function claimOrRequest(
    deps: IndexRootProfileTriggerDeps,
    indexRootId: string,
    runSession: RunSession,
    logger: Logger,
): Promise<Result<IndexRootProfileTrigger, IndexRootProfileTriggerRefusal>> {
    const storeFailed = (cause: DbError): Result<never, IndexRootProfileTriggerRefusal> => err({ kind: "store_failed", cause });
    const reconciled = await reconcileOrphanedIndexRootProfiles(deps.pool, indexRootId);
    if (reconciled.isErr()) return storeFailed(reconciled.error);
    if (reconciled.value.length > 0) logger.warn("the profile of the index root had no live workflow, and its row failed");

    // Each pass changes a row, or a concurrent trigger or terminal write changed it between the two writes.
    for (;;) {
        const requested = await requestIndexRootProfile(deps.pool, indexRootId);
        if (requested.isErr()) return storeFailed(requested.error);
        if (requested.value) return ok("requested");

        const summary = await summarizeIndexRootFiles(deps.pool, indexRootId);
        if (summary.isErr()) return storeFailed(summary.error);
        if (summary.value.count === 0) {
            const completed = await completeEmptyIndexRootProfile(deps.pool, indexRootId);
            if (completed.isErr()) return storeFailed(completed.error);
            if (!completed.value) continue;
            return ok("completed");
        }

        const workflowId = indexRootProfileWorkflowId(indexRootId, randomUUID());
        const claimed = await claimIndexRootProfile(deps.pool, indexRootId, workflowId);
        if (claimed.isErr()) return storeFailed(claimed.error);
        if (!claimed.value) continue;

        const started = await ResultAsync.fromPromise(
            deps.runLauncher.launch(deps.workflow, { workflowId }, { indexRootId, runSession, inputSummary: inputSummaryOf(summary.value) }),
            (cause) => cause,
        );
        if (started.isOk()) return ok("started");
        logger.error("the workflow of the profile did not start", { workflowId, ...logger.errorFields(started.error) });
        const failed = await failIndexRootProfile(deps.pool, indexRootId, workflowId, profileFailureReason(started.error));
        if (failed.isErr()) logger.error("the row of a profile that did not start did not fail", { workflowId, op: failed.error.op });
        return err({ kind: "launch_failed", cause: started.error });
    }
}

export type IndexRootProfileRemovalDeps = {
    readonly pool: Querier;
    readonly logger?: Logger;
    /** Ends the sandbox leases of the cancelled workflow at once. Absent: the owner test of each lease ends it. */
    readonly releaseLeasesOf?: (workflowIds: readonly string[]) => Promise<void>;
};

/** The most index root ids that one call of {@link removeIndexRootProfiles} takes. */
export const INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS = 500;

/** How many running profiles one removal cancels at one time. */
const REMOVAL_CANCEL_WIDTH = 8;

/** Why {@link removeIndexRootProfiles} removed nothing or stopped: more ids than {@link INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS}, or the store. */
export type IndexRootProfileRemovalRefusal = { readonly kind: "invalid"; readonly reason: string } | { readonly kind: "store_failed"; readonly cause: DbError };

/**
 * Remove the profiles of the index roots that the embedder deletes (contract H2), at most
 * {@link INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS} in one call. First cancel the workflow of each running profile, the same
 * as the stop of an analysis profile, {@link REMOVAL_CANCEL_WIDTH} at one time. Then delete the rows of the profiles
 * with one statement. The rows of the index roots in the file index reference those rows with `ON DELETE CASCADE`, thus
 * the same statement deletes them, and a replace of the index that a cancel did not stop writes no row after it: the
 * page of a replace needs the profile row of its index root. The cancelled body revokes its run session on its way out,
 * and a late next attempt claims no row, because a removed row is gone. A failed cancel stops the removal before the
 * delete, thus the embedder can call it again with the same ids.
 */
export function removeIndexRootProfiles(
    deps: IndexRootProfileRemovalDeps,
    params: { readonly indexRootIds: readonly string[] },
): ResultAsync<void, IndexRootProfileRemovalRefusal> {
    const indexRootIds = [...new Set(params.indexRootIds)];
    if (indexRootIds.length > INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS) {
        return errAsync({ kind: "invalid", reason: `a removal names more than ${INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS} index roots` });
    }
    const logger = (deps.logger ?? createNoopLogger()).named("index-root-profile");
    return readIndexRootProfiles(deps.pool, indexRootIds)
        .andThen((rows) => {
            const workflowIds = rows.flatMap(({ status, workflowId }) => (status === "running" && workflowId !== null ? [workflowId] : []));
            if (workflowIds.length === 0) return okAsync(undefined);
            const cancels = workflowIds.map(
                (workflowId) => () =>
                    ResultAsync.fromPromise(DBOS.cancelWorkflow(workflowId), (cause): DbError => ({
                        type: "mutation_failed",
                        op: "indexRootProfiles.cancel",
                        cause,
                    })).map(() => workflowId),
            );
            return ResultAsync.fromSafePromise(allWithConcurrency(cancels, REMOVAL_CANCEL_WIDTH)).andThen((results) => {
                const succeeded = results.flatMap((result) => (result.isOk() ? [result.value] : []));
                const firstFailure = results.find((result) => result.isErr());
                const cleanup =
                    succeeded.length === 0
                        ? okAsync(undefined)
                        : clearPausesOfWorks(deps.pool, succeeded).andThen(() =>
                              ResultAsync.fromSafePromise(
                                  (deps.releaseLeasesOf?.(succeeded) ?? Promise.resolve()).catch((failure: unknown) => {
                                      logger.error("the sandbox leases of removed profiles did not end", {
                                          workflowIds: succeeded,
                                          ...logger.errorFields(failure),
                                      });
                                  }),
                              ),
                          );
                return cleanup.andThen(() => (firstFailure?.isErr() ? errAsync(firstFailure.error) : okAsync(undefined)));
            });
        })
        .andThen(() => deleteIndexRootProfiles(deps.pool, indexRootIds))
        .map(() => undefined)
        .mapErr((cause): IndexRootProfileRemovalRefusal => ({ kind: "store_failed", cause }));
}

/** Fail each running index root profile whose workflow ended, or never started. An embedder runs it after the recovery of DBOS. */
export function reconcileIndexRootProfiles(pool: Querier): ResultAsync<string[], DbError> {
    return reconcileOrphanedIndexRootProfiles(pool);
}
