/**
 * The data profile of an index root (index-root-data-profile spec): one profile for each index root, over the files that
 * the host lists for it, under an index root scope. This module holds the start, the end with the next attempt, and
 * the removal, over the ledger `cortex_index_root_profiles`. The body is in `data-profile.ts`.
 *
 * The start and the end each run in one transaction that locks the row of the index root first, thus they are serial for
 * one index root. A start sets the request flag of a profile that runs, or it claims the row and enqueues a workflow. The
 * end writes the row, and it enqueues the next attempt when the flag is set. Thus a change during a profile is not lost,
 * and a claimed row always has its workflow.
 *
 * A trigger lists no file, because an embedder can call it for many index roots in one request, and a listing can take
 * minutes. The body lists the files and makes their items the same as the listing.
 */

import { createHash, randomUUID } from "node:crypto";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { err, errAsync, ok, okAsync, type Result, ResultAsync } from "neverthrow";

import { scopeRefusal } from "../auth/scope.js";
import type { AuthContext, IndexRootScope, RunSession } from "../auth/types.js";
import { DATA_PROFILE_RUN_LITERAL } from "../contracts/data-profile.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import type { LaunchOptions, LaunchQueue, RunLauncher } from "../execution/run-launcher.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { canPassLater, isUncertainCommit, tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import { passGate, type GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { elapsedSinceIso, recordRunCompleted } from "../lib/metrics.js";
import { unwrapOrThrow } from "../lib/result.js";
import { clearPausesOfWorks } from "../state/paused-work.js";
import {
    claimIndexRootProfile,
    deleteIndexRootProfiles,
    endIndexRootProfile,
    ensureIndexRootRow,
    lockIndexRootProfiles,
    setIndexRootProtected,
    type IndexRootProfileEnd,
    type IndexRootProfileEnding,
    type NotesLanding,
} from "../state/index-root-profiles.js";
import { resolveProjectViewOf, type ProjectIndexRoot, type ResolveProjectView, type ViewSession } from "../workspace/project-view.js";
import {
    DATA_PROFILE_AGENT_ID,
    DATA_PROFILE_STEP_LITERAL,
    isProfileEndNotStored,
    profileEndNotStored,
    profileRevoke,
    runProfileBody,
    type DataProfileDeps,
} from "./data-profile.js";

/** The name of the workflow of an index root profile. */
export const INDEX_ROOT_PROFILE_WORKFLOW = "index-root-profile";

/** The DBOS id of one attempt of the profile of an index root. Each attempt has its own id, and the row names it. */
export function indexRootProfileWorkflowId(indexRootId: string, nonce: string): string {
    return `indexrootprofile:${indexRootId}:${nonce}`;
}

/**
 * The queue of the profiles, apart from the runs. It is not `data-profile`, the queue of the harness before 0.70: DBOS starts
 * no workflow with no partition key from a queue with partitions, thus a profile that waits there must find that queue as it was.
 */
const PROFILE_QUEUE = "data-profile-by-organization";

/** How many profiles run at one time on one server, when the host gives no limit. */
export const DEFAULT_PROFILE_CONCURRENCY = 4;

/** The queue of the profiles with the limit of the host. */
export function profileQueueOf(concurrency: number = DEFAULT_PROFILE_CONCURRENCY): LaunchQueue {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
        throw new Error(`profileConcurrency must be a whole number of at least 1, not ${String(concurrency)}`);
    return { name: PROFILE_QUEUE, workerConcurrency: concurrency };
}

/**
 * The DBOS id of the attempt that follows the attempt `endedBy`. It is a function of that attempt alone, thus the step
 * of the end that runs again after its commit finds the attempt that it started.
 */
export function nextIndexRootProfileWorkflowId(indexRootId: string, endedBy: string): string {
    return indexRootProfileWorkflowId(indexRootId, createHash("sha256").update(endedBy).digest("hex").slice(0, 32));
}

/** Workflow input. JSON-serializable: DBOS persists it as the input row of the workflow. */
export type IndexRootProfileWorkflowInput = {
    readonly indexRootId: string;
    /** The run session of the index root scope, from the run authorizer at the trigger. The body never mints. */
    readonly runSession: RunSession;
    /** The place of this attempt and of each attempt that follows it between the profiles of the organization. The lowest number starts first. */
    readonly priority?: number;
};

/** The construction-time deps of the body of an index root profile. */
export type IndexRootProfileDeps = DataProfileDeps & {
    /** Starts the next attempt of a profile during which a trigger set the request flag. */
    readonly runLauncher: RunLauncher;
    readonly queue: LaunchQueue;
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
    const { indexRootId, runSession } = input;
    const workflowId = DBOS.workflowID;
    if (workflowId === undefined) throw new Error("the profile of an index root runs inside its workflow, because its row names the workflow");
    const logger = (deps.logger ?? createNoopLogger()).named("index-root-profile").with({ indexRootId });
    await runProfileBody({
        indexRootId,
        runSession,
        workflowId,
        deps,
        logger,
        settle: (end, land) => settleProfile(input, workflowId, end, land, deps, logger),
    });
}

/**
 * Write the end of the attempt `workflowId`, and in the same transaction start the next attempt when a trigger asked for
 * one. The next attempt takes over the run session, and otherwise this attempt gives it up.
 */
async function settleProfile(
    input: IndexRootProfileWorkflowInput,
    workflowId: string,
    end: IndexRootProfileEnding,
    land: NotesLanding | undefined,
    deps: IndexRootProfileBodyDeps,
    logger: Logger,
): Promise<void> {
    const { indexRootId, runSession } = input;
    const nextWorkflowId = nextIndexRootProfileWorkflowId(indexRootId, workflowId);
    let tries = 0;
    const continued = await DBOS.runStep(
        async () => {
            const written: { end: IndexRootProfileEnd } = { end: { kind: "lost" } };
            const stored = await deps.runLauncher.launchWith(deps.workflow, launchOptionsOf(deps.queue, nextWorkflowId, input), (client) =>
                endIndexRootProfile(client, indexRootId, workflowId, end, nextWorkflowId, land).map((ended) => {
                    written.end = ended;
                    return ended.kind === "next" ? input : null;
                }),
            );
            if (stored.isErr() && canPassLater(stored.error)) throw profileEndNotStored(stored.error);
            unwrapOrThrow(stored);
            if (written.end.kind === "lost") {
                // After a crash or a lost answer of the commit this step runs again, and the row then belongs to the attempt that it started.
                logger.warn("the row is not running under this attempt", { write: end.status });
                return (await DBOS.getWorkflowStatus(nextWorkflowId)) !== null;
            }
            if (end.status !== "unchanged")
                recordRunCompleted({ workflow: "data_profile", status: end.status, durationMs: elapsedSinceIso(written.end.startedAt) });
            return written.end.kind === "next";
        },
        // With `false` at the last try the body gets the error of the step, and not the one of DBOS for the retries.
        { name: "index-root-profile.settle", ...END_RETRY, shouldRetry: (error) => isProfileEndNotStored(error) && ++tries < END_RETRY.maxAttempts },
    );
    if (continued) {
        logger.info("the next attempt of the profile holds the run session", { nextWorkflowId });
        return;
    }
    await profileRevoke(deps, runSession, logger)(end.status === "failed" ? "data-profile-failed" : "data-profile-completed");
}

/** The result can hold the paid work of a model, thus the tries outlast a short outage of the database. */
const END_RETRY = { retriesAllowed: true, maxAttempts: 4, intervalSeconds: 1, backoffRate: 2 } as const;

/** The partition is the organization, thus one organization holds at most one place of a server. */
function launchOptionsOf(queue: LaunchQueue, workflowId: string, { runSession, priority }: IndexRootProfileWorkflowInput): LaunchOptions {
    return { workflowId, place: { queue, partitionKey: runSession.identity.org }, priority };
}

/**
 * The run sessions that the inputs of the given profile workflows hold. A caller reads them before the commit that takes
 * the workflow out of its row, because no later call finds the id.
 */
export function runSessionsOf(workflowIds: readonly string[]): ResultAsync<RunSession[], DbError> {
    if (workflowIds.length === 0) return okAsync([]);
    return tryQuery("indexRootProfiles.sessions", async () => {
        const workflows = await DBOS.listWorkflows({ workflowIDs: [...workflowIds], loadInput: true, loadOutput: false });
        // SAFETY: only the start and the end of a profile enqueue a workflow under an id of the ledger, and each gives this input.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
        return workflows.flatMap(({ input }) => (input ?? []) as IndexRootProfileWorkflowInput[]).map(({ runSession }) => runSession);
    });
}

/**
 * Revoke the run sessions of ended profiles. A workflow that DBOS gave up, or that a cancel met in the queue, runs no
 * code that revokes. A revoke of a session that its body revoked gives `ok` (`RunAuthorizer`). A caller revokes also
 * when its transaction failed: the workflow ended in each case, and a commit that gave no answer can hold.
 */
export async function revokeSessions(
    deps: Pick<IndexRootProfileDeps, "runAuthorizer">,
    runSessions: readonly RunSession[],
    reason: string,
    logger: Logger,
): Promise<void> {
    const revokes = runSessions.map((runSession) => () => profileRevoke(deps, runSession, logger)(reason));
    await allWithConcurrency(revokes, REVOKE_WIDTH);
}

/** How many run sessions one call revokes at one time. */
const REVOKE_WIDTH = 8;

/**
 * What a trigger did:
 * - `started`: the trigger claimed the row, and the workflow of a profile runs or waits in the queue. A profile of an index root with no file
 *   to describe completes with no result and no model.
 * - `requested`: a profile runs, and the trigger set its request flag, thus that profile starts one more attempt.
 */
export type IndexRootProfileTrigger = "started" | "requested";

/**
 * Why a trigger started nothing. A gate refusal comes before any row changes: the scope holds a refused id, the run
 * authorizer refused, or the view of the index root scope does not hold the index root.
 */
export type IndexRootProfileTriggerRefusal = GateRefusal | { readonly kind: "store_failed"; readonly cause: DbError };

export type IndexRootProfileTriggerDeps = {
    readonly logger?: Logger;
    readonly pool: Connectable;
    readonly runAuthorizer: RunAuthorizer;
    readonly runLauncher: RunLauncher;
    readonly queue: LaunchQueue;
    readonly resolveProjectView: ResolveProjectView;
    readonly workflow: (input: IndexRootProfileWorkflowInput) => Promise<void>;
};

export type IndexRootProfileTriggerParams = {
    /** The auth of the background work of the embedder for the index root. The run authorizer makes the run session from it. */
    readonly auth: AuthContext;
    readonly indexRootId: string;
    /** The place between the profiles of the organization, 0 to 2,147,483,647. The lowest number starts first, and an absent priority is 0. */
    readonly priority?: number;
};

/**
 * Trigger the profile of an index root whose files a model did not describe yet (contract H2). The embedder selects the moment. The view of the index root
 * scope must hold the index root before any row changes, thus the harness makes no row and no tree for an index root
 * that the embedder does not hold.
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

/** The index root as the view of its own scope holds it, or the refusal of one that the view does not hold. */
export async function heldIndexRoot(
    resolveProjectView: ResolveProjectView,
    session: ViewSession,
    indexRootId: string,
    logger: Logger,
): Promise<Result<ProjectIndexRoot, GateRefusal>> {
    const view = await resolveProjectViewOf(resolveProjectView, session, undefined, logger);
    const indexRoot = view.isOk() ? view.value.project.indexRoots.find((each) => each.indexRootId === indexRootId) : undefined;
    if (indexRoot !== undefined) return ok(indexRoot);
    logger.warn("the view of the index root scope does not hold the index root", { failure: view.isErr() ? view.error.kind : "not_held" });
    return err(
        viewRefusal(view.isErr() ? "the view of the index root scope could not be resolved" : "the view of the index root scope does not hold the index root"),
    );
}

async function authorizeAndTrigger(
    deps: IndexRootProfileTriggerDeps,
    params: IndexRootProfileTriggerParams,
): Promise<Result<IndexRootProfileTrigger, IndexRootProfileTriggerRefusal>> {
    const { indexRootId, priority } = params;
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

    return startOrRequest(deps, { indexRootId, runSession, priority }, held.value.protected, logger);
}

/**
 * Claim the row and start a profile, or set the request flag of the one that runs. A run session that no profile holds is
 * revoked. The row gets the `protected` of the view in the same transaction, because the words of another index root can
 * wait for it.
 */
async function startOrRequest(
    deps: IndexRootProfileTriggerDeps,
    input: IndexRootProfileWorkflowInput,
    isProtected: boolean,
    logger: Logger,
): Promise<Result<IndexRootProfileTrigger, IndexRootProfileTriggerRefusal>> {
    const { indexRootId, runSession } = input;
    const workflowId = indexRootProfileWorkflowId(indexRootId, randomUUID());
    const dead: RunSession[] = [];
    const launched = await deps.runLauncher.launchWith(deps.workflow, launchOptionsOf(deps.queue, workflowId, input), (client) =>
        ensureIndexRootRow(client, indexRootId)
            .andThen(() => setIndexRootProtected(client, indexRootId, isProtected))
            .andThen(() => claimIndexRootProfile(client, indexRootId, workflowId))
            .andThen((claim) => {
                if (claim.kind === "requested") return okAsync(null);
                const ended = claim.deadWorkflowId === null ? [] : [claim.deadWorkflowId];
                return runSessionsOf(ended)
                    .andTee((sessions) => dead.push(...sessions))
                    .andThen(() => clearPausesOfWorks(client, ended))
                    .map(() => input);
            }),
    );
    await revokeSessions(deps, dead, "data-profile-ended", logger);
    let outcome: Result<boolean, DbError> = launched;
    if (launched.isErr() && isUncertainCommit(launched.error)) {
        const exists = await workflowOfLostStart(deps.pool, indexRootId, workflowId);
        if (exists.isErr()) {
            logger.warn("the start of a profile is unresolved, and its authorization stays", { workflowId, ...logger.errorFields(exists.error) });
            return err({ kind: "store_failed", cause: launched.error });
        }
        if (exists.value) outcome = ok(true);
    }
    if (outcome.isOk() && outcome.value) return ok("started");
    await profileRevoke(deps, runSession, logger)("data-profile-not-started");
    return outcome.isOk() ? ok("requested") : err({ kind: "store_failed", cause: outcome.error });
}

/**
 * Whether a start whose commit gave no answer made its workflow. The insert and the lock wait for the end of that
 * transaction. The `err` of the answer rolls the insert back, thus a start that took no effect leaves no row.
 */
function workflowOfLostStart(pool: Connectable, indexRootId: string, workflowId: string): ResultAsync<boolean, DbError> {
    return withTransaction<never, DbError | { readonly exists: boolean }>(pool, "indexRootProfiles.lostStart", (client) =>
        ensureIndexRootRow(client, indexRootId)
            .andThen(() => lockIndexRootProfiles(client, [indexRootId]))
            .andThen(() => tryQuery("indexRootProfiles.lostStart.workflow", () => DBOS.getWorkflowStatus(workflowId)))
            .andThen((status) => err({ exists: status !== null })),
    ).orElse((end) => ("exists" in end ? ok(end.exists) : err(end)));
}

export type IndexRootProfileRemovalDeps = {
    readonly pool: Connectable;
    readonly runAuthorizer: RunAuthorizer;
    readonly logger?: Logger;
    /** Ends the sandbox leases of the canceled workflows at once. Absent: the owner test of each lease ends it. */
    readonly releaseLeasesOf?: (workflowIds: readonly string[]) => Promise<void>;
};

/** The most index root ids that one call of {@link removeIndexRootProfiles} takes. */
export const INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS = 500;

/** Why {@link removeIndexRootProfiles} removed nothing: more ids than {@link INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS}, or the store. */
export type IndexRootProfileRemovalRefusal = { readonly kind: "invalid"; readonly reason: string } | { readonly kind: "store_failed"; readonly cause: DbError };

/**
 * Remove the profiles of the index roots that the embedder deletes (contract H2), at most
 * {@link INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS} in one call. One transaction locks the rows, cancels the workflow of each
 * running profile, and deletes the rows. Thus an end that comes first gives its next attempt to the cancel, and an end that
 * comes later finds no row and starts nothing. The items, the notes, and the downloads of the index roots reference
 * those rows with `ON DELETE CASCADE`, thus a write that a cancel did not stop adds none after it. A failure keeps the
 * rows, thus the embedder can call the removal again with the same ids. DBOS commits the cancel on a connection of its
 * own. Thus after a later failure the rows name canceled workflows and read as `failed`, and the removal still revokes
 * the sessions and ends the leases of those workflows.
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
    return new ResultAsync(
        (async () => {
            const canceled: { readonly ids: string[]; readonly sessions: RunSession[] } = { ids: [], sessions: [] };
            const removed = await withTransaction(deps.pool, "indexRootProfiles.remove", (client) =>
                lockIndexRootProfiles(client, indexRootIds).andThen((rows) => {
                    const running = rows.flatMap(({ status, workflowId }) => (status === "running" && workflowId !== null ? [workflowId] : []));
                    return runSessionsOf(running).andThen((sessions) =>
                        cancelWorkflows(running)
                            .andTee(() => {
                                canceled.ids.push(...running);
                                canceled.sessions.push(...sessions);
                            })
                            .andThen(() => clearPausesOfWorks(client, running))
                            .andThen(() => deleteIndexRootProfiles(client, indexRootIds)),
                    );
                }),
            );
            if (canceled.ids.length > 0) {
                await revokeSessions(deps, canceled.sessions, "data-profile-removed", logger);
                await deps.releaseLeasesOf?.(canceled.ids).catch((failure: unknown) => {
                    logger.error("the sandbox leases of removed profiles did not end", { workflowIds: canceled.ids, ...logger.errorFields(failure) });
                });
            }
            return removed.map(() => undefined).mapErr((cause): IndexRootProfileRemovalRefusal => ({ kind: "store_failed", cause }));
        })(),
    );
}

function cancelWorkflows(workflowIds: string[]): ResultAsync<void, DbError> {
    return workflowIds.length === 0 ? okAsync(undefined) : tryMutation("indexRootProfiles.cancel", () => DBOS.cancelWorkflows(workflowIds));
}
