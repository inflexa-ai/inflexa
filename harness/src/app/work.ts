/**
 * The durable work of an analysis, as a host lists, stops, resumes, and holds it (work-pause spec).
 *
 * A work is a chat turn, a run, or a background call. Each work that is active is in the list, and a work that waits
 * in a pause carries each of its waiting workflows. One work can have more than one waiting workflow: a sub-agent
 * of a turn and each step of a run wait in their own workflows. A stop ends a work in each state. A resume and a
 * hold reach only a work that waits. Only a client resumes paused work.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import type { AnalysisWorkKind, PauseCause, PauseWaiter } from "../contracts/chat-parts.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { dbosClientFor } from "../execution/dbos-workflow-purger.js";
import { EXTERNAL_CANCEL_REASON, type RunCanceler } from "../execution/run-canceler.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { tryMutation, withTransaction } from "../lib/db-result.js";
import { deliverNotice, passGate } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { turnCredentials } from "../loop/turn-credentials.js";
import { runningCallsOfAnalysis } from "../background/call-rows.js";
import { backgroundItemOf, type BackgroundItem } from "../background/descriptor.js";
import { queryThreadsWaitingForPerson } from "../inbox/claim.js";
import { queryTurns } from "../state/active-turns.js";
import { queryWorkByAnalyses, type WorkByAnalysesInput } from "../state/active-work.js";
import { clearPauses, queryPauses, queryPausesOfWork, type PauseRecord } from "../state/paused-work.js";
import { lockRun, queryActiveRunsByAnalysis, queryRun } from "../state/runs.js";
import { HOLD_MESSAGE, RESUME_MESSAGE } from "../workflows/pause.js";
import { attentionOfAnalysis, type Attention } from "./attention.js";
import type { ChatTurnSession } from "./chat-turn.js";
import { defaultKindRegistry, type KindRegistry } from "../inbox/kinds.js";
import { analysisScopeOf } from "../auth/types.js";

/** One waiting workflow of a paused work. */
export type PausedWorkflow = {
    readonly workflowId: string;
    /** What waits. Absent for a wait that started before the harness recorded the waiter. */
    readonly waiter?: PauseWaiter;
    readonly state: "retrying" | "paused";
    readonly cause: PauseCause;
    /** The count of timer retries before this wait. */
    readonly attempt: number;
    /** ISO 8601. Present for the state `retrying` only. */
    readonly retryAt?: string;
    /** ISO 8601. */
    readonly pausedAt: string;
    /** The only person who can resume the wait. `null`: nobody can resume it. It can differ from the user id of the `Work`. */
    readonly userId: string | null;
};

/** One active work: a turn, a run, or a background call. */
export type Work = {
    /** The turn id, the run id, or the call id. */
    readonly workId: string;
    readonly kind: AnalysisWorkKind;
    /** The analysis of the work, as its own row names it. */
    readonly analysisId: string;
    readonly threadId?: string;
    /**
     * The opaque user id of the person of the work, or `null`. It comes from the source row: the claim of a turn or the
     * run row. A work that only its pause rows name takes the user of its rows.
     */
    readonly userId: string | null;
    /** Each waiting workflow of the work. Empty for a work that runs. */
    readonly waiting: readonly PausedWorkflow[];
    /** The background item of a call, with its tool. Present for the kind `call` only. */
    readonly call?: BackgroundItem & { readonly tool: string };
};

/** A thread whose inbox holds an item that waits for a person, because the host gives no credential for the thread. */
export type ThreadWaitingForPerson = { readonly threadId: string; readonly since: string };

export type WorkStop = { readonly kind: "stopped"; readonly work: Work } | { readonly kind: "not_found" };

export type WorkResume =
    | { readonly kind: "resumed"; readonly workflows: number }
    | { readonly kind: "not_found" }
    /** The work holds the credential of another person, thus it stays paused. `userId` is the person who can resume it, `null` when nobody can. */
    | { readonly kind: "refused"; readonly cause: "other_person"; readonly userId: string | null; readonly reason: string }
    /** The host refused to renew the run credential, thus the work stays paused. */
    | { readonly kind: "refused"; readonly cause: "renewal_refused"; readonly reason: string };

/** `workflows` is the count of waits in `retrying` that the hold reached. A wait in `paused` needs no hold. */
export type WorkHold = { readonly kind: "held"; readonly workflows: number } | { readonly kind: "not_found" };

export type { WorkByAnalysesInput } from "../state/active-work.js";

/** The durable work of a runtime, as a host uses it. */
export type WorkSurface = {
    /**
     * The active work of an analysis, or of each analysis when `analysisId` is absent: each turn that holds a thread,
     * each `running` run, and each background call that runs. The count of reads does not depend on the count of analyses.
     * A pause row whose workflow ended is not in it, and the list deletes that row.
     */
    list(analysisId?: string): Promise<Work[]>;
    /**
     * The active work of a list of analyses, with each waiting workflow of each work, under the rules of `list`. A user
     * id narrows the result to the work of that person, and a work with no user never matches. At most `limit` items
     * come back, and the limit clamps to 1 to 200. The items come in this order, with the waits that the status read
     * confirms: the work that waits, the oldest pause first; the runs that do not wait, the newest start first; the
     * turns that do not wait, by work id. The read sends one statement over the app tables, whatever the
     * length of the list, and then one DBOS status read. The limit applies before the status read, thus a work whose
     * workflow ended leaves a result with fewer items, and a row of an ended pause can change which work fills the limit.
     * An empty list gives an empty result and sends no query.
     */
    listByAnalyses(input: WorkByAnalysesInput): Promise<Work[]>;
    /**
     * Stop the work, in each state: a turn stops, a run cancels with its children, and a background call ends. Work of a
     * different analysis than the session gives `not_found`. It rejects when the run did not end. The run is still active then,
     * and a later stop ends it.
     */
    stop(session: ChatTurnSession, workId: string): Promise<WorkStop>;
    /**
     * Resume the work: each of its waiting workflows sends its request again. A wait in `retrying` ends at once, thus
     * the same call is "retry now". For a turn, the credential of the session goes to the turn first. For a
     * run, the host renews the run credential under the session first. Only the person who started the work resumes it.
     * A refusal sends nothing. A run that a stop or a retry ends during the renewal gives `not_found`, and its credential
     * ends again. Work of a different analysis than the session gives `not_found`.
     */
    resume(session: ChatTurnSession, workId: string): Promise<WorkResume>;
    /**
     * Hold the work: each of its waits in `retrying` moves to `paused`, and its timer stops. The work then waits for a
     * resume. Work of a different analysis than the session gives `not_found`.
     */
    hold(session: ChatTurnSession, workId: string): Promise<WorkHold>;
    /** The threads of an analysis whose inbox waits for a person: an item could not start a turn with no credential. */
    threadsWaitingForPerson(analysisId: string): Promise<ThreadWaitingForPerson[]>;
    /** The attention of each thread of an analysis that waits for a person, for a section of the work that needs the person. */
    attention(analysisId: string): Promise<{ readonly threadId: string; readonly attention: Attention }[]>;
};

export type WorkDeps = {
    readonly pool: Pool;
    readonly runAuthorizer: RunAuthorizer;
    readonly logger?: Logger;
    /** The stop of a chat turn. */
    readonly stopTurn: (turnId: string) => Promise<void>;
    readonly runCanceler: RunCanceler;
    /** The stop of a background call. Absent: a background call is not in the list. */
    readonly stopCall?: (callId: string) => Promise<unknown>;
    /** The kinds of the inbox, for the title of a held item. Absent: the kinds of the harness. */
    readonly kinds?: KindRegistry;
};

/** The workflow statuses that can still wait. */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["PENDING", "ENQUEUED"]);

/** The provenance of a run cancel that a stop of work makes. */
const WORK_STOP_PROVENANCE = { agentId: "work-stop", callPath: ["work-stop"] };

/** One item of `listByAnalyses` with the keys of its order. */
type ListedWork = {
    readonly item: Work;
    /** 0 for a work that waits, 1 for a run that does not wait, 2 for the other work. */
    readonly group: 0 | 1 | 2;
    /** The ISO 8601 time of the oldest confirmed pause. Set when the group is 0. */
    readonly waitedSince: string | undefined;
    readonly startedAt: string | null;
};

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function compareListed(left: ListedWork, right: ListedWork): number {
    if (left.group !== right.group) return left.group - right.group;
    switch (left.group) {
        case 0:
            return compareText(left.waitedSince ?? "", right.waitedSince ?? "") || compareText(left.item.workId, right.item.workId);
        case 1:
            return compareText(right.startedAt ?? "", left.startedAt ?? "") || compareText(right.item.workId, left.item.workId);
        case 2:
            return compareText(left.item.workId, right.item.workId);
        default: {
            const exhaustive: never = left.group;
            throw new Error(`unknown group: ${String(exhaustive)}`);
        }
    }
}

function workflowOf(record: Omit<PauseRecord, "runSession">): PausedWorkflow {
    return {
        workflowId: record.workflowId,
        waiter: record.waiter,
        state: record.state,
        cause: record.cause,
        attempt: record.attempt,
        retryAt: record.retryAt,
        pausedAt: record.pausedAt,
        userId: record.userId,
    };
}

async function activeWorkflows(workflowIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (workflowIds.length === 0) return new Set();
    const statuses = await DBOS.listWorkflows({ workflowIDs: [...workflowIds], loadInput: false, loadOutput: false });
    return new Set(statuses.filter((status) => ACTIVE_STATUSES.has(status.status)).map((status) => status.workflowID));
}

export function createWork(deps: WorkDeps): WorkSurface {
    const logger = (deps.logger ?? createNoopLogger()).named("harness.work");

    async function list(analysisId?: string): Promise<Work[]> {
        const [records, turns, runs, calls] = await Promise.all([
            (async () => unwrapOrThrow(await queryPauses(deps.pool, analysisId)))(),
            (async () => unwrapOrThrow(await queryTurns(deps.pool, analysisId)))(),
            (async () => unwrapOrThrow(await queryActiveRunsByAnalysis(deps.pool, analysisId)))(),
            (async () => (deps.stopCall === undefined ? [] : unwrapOrThrow(await runningCallsOfAnalysis(deps.pool, analysisId))))(),
        ]);
        const active = await activeWorkflows([...records.map((record) => record.workflowId), ...turns.map((turn) => turn.turnId)]);

        const ended = records.filter((record) => !active.has(record.workflowId)).map((record) => record.workflowId);
        if (ended.length > 0) {
            const cleared = await clearPauses(deps.pool, ended);
            if (cleared.isErr()) logger.warn("the rows of ended pauses did not clear", { op: cleared.error.op, workflows: ended.length });
        }
        // A promoted sub-agent waits as its call, and not as the turn that it left.
        const callOfChild = new Map(calls.flatMap((call) => (call.childWorkflowId === undefined ? [] : [[call.childWorkflowId, call.callId] as const])));
        const waitingOf = new Map<string, PausedWorkflow[]>();
        for (const record of records) {
            if (!active.has(record.workflowId)) continue;
            const workId = callOfChild.get(record.workflowId) ?? record.workId;
            waitingOf.set(workId, [...(waitingOf.get(workId) ?? []), workflowOf(record)]);
        }

        const work = new Map<string, Work>();
        const add = (workId: string, kind: AnalysisWorkKind, itemAnalysisId: string, threadId: string | undefined, userId: string | null): void => {
            if (work.has(workId)) return;
            work.set(workId, { workId, kind, analysisId: itemAnalysisId, threadId, userId, waiting: waitingOf.get(workId) ?? [] });
        };
        // A claim can outlive its turn, thus a turn is active while its workflow is. A `running` run is active while
        // its row is, because the run canceler also converges a row whose workflow ended.
        for (const turn of turns) if (active.has(turn.turnId)) add(turn.turnId, "turn", turn.analysisId, turn.threadId, turn.userId);
        for (const run of runs) add(run.runId, "run", run.analysisId, run.threadId ?? undefined, run.userId);
        for (const call of calls) {
            if (work.has(call.callId)) continue;
            work.set(call.callId, {
                workId: call.callId,
                kind: "call",
                analysisId: call.analysisId,
                threadId: call.threadId,
                userId: null,
                waiting: waitingOf.get(call.callId) ?? [],
                call: { ...backgroundItemOf(call), tool: call.tool },
            });
        }
        for (const record of records) {
            if (active.has(record.workflowId) && !callOfChild.has(record.workflowId))
                add(record.workId, record.workKind, record.analysisId, record.threadId, record.userId);
        }
        return [...work.values()];
    }

    async function listByAnalyses(input: WorkByAnalysesInput): Promise<Work[]> {
        const candidates = unwrapOrThrow(await queryWorkByAnalyses(deps.pool, input));
        const active = await activeWorkflows(
            candidates.flatMap((candidate) => [
                ...candidate.pauses.map((pause) => pause.workflowId),
                ...(candidate.source === "turn" ? [candidate.workId] : []),
            ]),
        );

        const ended = candidates.flatMap((candidate) => candidate.pauses.filter((pause) => !active.has(pause.workflowId)).map((pause) => pause.workflowId));
        if (ended.length > 0) {
            const cleared = await clearPauses(deps.pool, ended);
            if (cleared.isErr()) logger.warn("the rows of ended pauses did not clear", { op: cleared.error.op, workflows: ended.length });
        }

        const entries: ListedWork[] = [];
        for (const candidate of candidates) {
            const waiting = candidate.pauses.filter((pause) => active.has(pause.workflowId));
            const first = waiting[0];
            const sourceRuns = candidate.source === "run" || (candidate.source === "turn" && active.has(candidate.workId));
            const order = { waitedSince: first?.pausedAt, startedAt: candidate.startedAt };
            const group = first !== undefined ? 0 : candidate.source === "run" ? 1 : 2;
            if (sourceRuns) {
                const item: Work = {
                    workId: candidate.workId,
                    kind: candidate.kind,
                    analysisId: candidate.analysisId,
                    threadId: candidate.threadId ?? undefined,
                    userId: candidate.userId,
                    waiting: waiting.map(workflowOf),
                };
                entries.push({ item, group, ...order });
                continue;
            }
            // A work that only its waiting workflows names takes its attributes from its first waiting row, the rule of `list`.
            if (first === undefined) continue;
            const item: Work = {
                workId: candidate.workId,
                kind: first.workKind,
                analysisId: first.analysisId,
                threadId: first.threadId,
                userId: first.userId,
                waiting: waiting.map(workflowOf),
            };
            entries.push({ item, group, ...order });
        }
        // The statement ordered the candidates by the rows of its pauses, and a row of an ended pause can have moved a
        // work. The order of the result comes from the waits that the status read confirmed.
        return entries.sort(compareListed).map((entry) => entry.item);
    }

    /** Revoke the mandate of a canceled run, because the renewal of this resume can come after the revoke of the cancel. */
    async function revokeRenewed(runId: string, session: ChatTurnSession): Promise<void> {
        const { analysisId } = analysisScopeOf(session.scope);
        const mandateId = unwrapOrThrow(await queryRun(deps.pool, runId, { analysisId }))?.mandateId ?? null; // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
        if (mandateId === null) return;
        const revoked = await deliverNotice(
            logger.with({ runId, mandateId }),
            "RunAuthorizer.revokeByMandateId",
            deps.runAuthorizer.revokeByMandateId({ mandateId, auth: session.auth }, EXTERNAL_CANCEL_REASON),
        );
        if (!revoked) logger.error("the renewed authorization of a canceled run is still usable", { runId, mandateId });
    }

    return {
        list,
        listByAnalyses,

        async stop(session, workId) {
            const work = (await list(analysisScopeOf(session.scope).analysisId)).find((candidate) => candidate.workId === workId);
            if (work === undefined) return { kind: "not_found" };
            switch (work.kind) {
                case "turn":
                    await deps.stopTurn(workId);
                    break;
                case "run": {
                    const { outcome, finalStatus, converged } = await deps.runCanceler.cancel(workId, { ...session, provenance: WORK_STOP_PROVENANCE });
                    // The canceler logged the cause. The run is still in the list, thus the person can stop it again.
                    if (finalStatus === "running") throw new Error(`the run ${workId} did not end, thus the stop must be tried again`);
                    // A run that ended before the cancel converged nothing, and needs nothing.
                    if (outcome === "canceled" && !(converged.steps && converged.charge && converged.mandate)) {
                        logger.warn("the stop of a run did not converge", { workId, ...converged });
                    }
                    break;
                }
                case "call":
                    await deps.stopCall?.(workId);
                    break;
                default: {
                    const exhaustive: never = work.kind;
                    throw new Error(`unknown work kind: ${String(exhaustive)}`);
                }
            }
            logger.info("work stopped", { workId, kind: work.kind });
            return { kind: "stopped", work };
        },

        async resume(session, workId) {
            const { analysisId } = analysisScopeOf(session.scope);
            const records = unwrapOrThrow(await queryPausesOfWork(deps.pool, { analysisId }, workId));
            if (records.length === 0) return { kind: "not_found" };
            // The resumed work runs under the identity and the credential of this session, thus only the person of the work resumes
            // it. Work with no recorded person has nobody who can resume it.
            const refusalOf = (waiting: readonly PauseRecord[]): Extract<WorkResume, { readonly kind: "refused" }> | undefined => {
                const ofOther = waiting.find((record) => record.userId !== session.identity.user);
                if (ofOther === undefined) return undefined;
                logger.warn("work resume refused", { workId, reason: "not_person_of_work" });
                return { kind: "refused", cause: "other_person", userId: ofOther.userId, reason: "only the person who started the work resumes it" };
            };
            const refused = refusalOf(records);
            if (refused !== undefined) return refused;
            // Each workflow of one work holds the same run credential, thus one renewal covers the work.
            const runSession = records.find((record) => record.runSession !== undefined)?.runSession;
            if (runSession !== undefined) {
                const renewed = await passGate("RunAuthorizer.renew", deps.runAuthorizer.renew(runSession, session.auth));
                if (renewed.isErr()) {
                    logger.warn("work resume refused", { workId, reason: renewed.error.reason });
                    return { kind: "refused", cause: "renewal_refused", reason: renewed.error.reason };
                }
            }
            // The credential of a chat turn belongs to its thread, thus the sub-agents and the calls of the thread read it too.
            const threadOfTurn = records.find(
                (record) => (record.workKind === "turn" || record.workKind === "call") && record.threadId !== undefined,
            )?.threadId;
            if (threadOfTurn !== undefined) turnCredentials.put(threadOfTurn, session);
            // One send for each waiting workflow of the work. The key of the send is the topic of its pause, thus a
            // second resume of the same pause sends nothing new.
            let workflows = records.length;
            if (records.some((record) => record.workKind === "run")) {
                const dbos = await dbosClientFor(deps.pool, logger);
                // The retry of a paused run ends the row under the same lock, and it reads these messages. Thus one of the two
                // wins. A step can pause during the renewal, thus the read under the lock gives the waits.
                const sent = await withTransaction<number | "canceled" | WorkResume>(deps.pool, "work.resumeRun", (client) =>
                    lockRun(client, { runId: workId, analysisId }).andThen((status) => {
                        // The body of a run that ends in another status still works under the credential, and revokes it itself.
                        if (status === "canceled") return okAsync(status);
                        if (status !== null && status !== "running") return okAsync(0);
                        return queryPausesOfWork(client, { analysisId }, workId).andThen((waiting) => {
                            const refusedNow = refusalOf(waiting);
                            if (refusedNow !== undefined) return okAsync(refusedNow);
                            return tryMutation("work.resumeRun", async () => {
                                for (const { workflowId, topic } of waiting) {
                                    // SAFETY: `withTransaction` opened the client on `deps.pool`, a `Pool` of `pg`, thus it is a `PoolClient`.
                                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
                                    await dbos.sendInTransaction(client as PoolClient, workflowId, RESUME_MESSAGE, topic, topic);
                                }
                                return waiting.length;
                            });
                        });
                    }),
                );
                const outcome = unwrapOrThrow(sent);
                if (outcome === "canceled") {
                    if (runSession !== undefined) await revokeRenewed(workId, session);
                    return { kind: "not_found" };
                }
                if (typeof outcome !== "number") {
                    if (runSession !== undefined) {
                        const suspended = await deliverNotice(
                            logger.with({ workId }),
                            "RunAuthorizer.suspend",
                            deps.runAuthorizer.suspend(runSession, "resume-refused"),
                        );
                        if (!suspended) logger.error("the renewed authorization of a paused run is still usable", { workId });
                    }
                    return outcome;
                }
                if (outcome === 0) return { kind: "not_found" };
                workflows = outcome;
            } else {
                await Promise.all(records.map((record) => DBOS.send(record.workflowId, RESUME_MESSAGE, record.topic, record.topic)));
            }
            logger.info("work resumed", { workId, workflows });
            return { kind: "resumed", workflows };
        },

        async threadsWaitingForPerson(analysisId) {
            return unwrapOrThrow(await queryThreadsWaitingForPerson(deps.pool, analysisId));
        },

        async attention(analysisId) {
            return unwrapOrThrow(await attentionOfAnalysis(deps.pool, deps.kinds ?? defaultKindRegistry(), analysisId));
        },

        async hold(session, workId) {
            const records = unwrapOrThrow(await queryPausesOfWork(deps.pool, { analysisId: analysisScopeOf(session.scope).analysisId }, workId));
            if (records.length === 0) return { kind: "not_found" };
            const retrying = records.filter((record) => record.state === "retrying");
            // The key of the send names the pause, thus a second hold of the same pause sends nothing new.
            await Promise.all(retrying.map((record) => DBOS.send(record.workflowId, HOLD_MESSAGE, record.topic, `${record.topic}:hold`)));
            logger.info("work held", { workId, workflows: retrying.length });
            return { kind: "held", workflows: retrying.length };
        },
    };
}
