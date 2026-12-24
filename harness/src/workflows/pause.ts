/**
 * The pause of durable work (work-pause spec).
 *
 * A failure that a person or time can repair does not fail the work. The workflow that meets it waits in its own
 * body with `DBOS.recv`, on the topic of its pause, and the work goes on when the wait ends. The workflow stays
 * active, thus a recovery after a crash replays it to the same wait: the failed call, the row, and the part of the
 * pause come back from the checkpoints. A `recv` that completed replays its message, thus a resume never runs
 * twice.
 *
 * A wait in `retrying` ends at its deadline, and the work sends the request again. A wait in `paused` ends only
 * with the message of a resume, or with a stop. The server never sends that message by itself.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { ok, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { RunSession } from "../auth/types.js";
import {
    AccessRefused,
    agentOrThrow,
    CredentialRefused,
    CredentialSignInNeeded,
    fatalHostFailureOf,
    hostFailureOf,
    HostOutage,
    type AgentBuild,
    type HostFailure,
    type SignInNeed,
} from "../catalog/sign-in.js";
import type { PauseCause, PauseEnd, PauseWaiter, WorkKind, PausePart } from "../contracts/chat-parts.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable } from "../lib/db-result.js";
import { deliverNotice } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { trackWorkPaused } from "../lib/metrics.js";
import { unwrapOrThrow } from "../lib/result.js";
import { isTurnCredentialMissing } from "../loop/turn-credentials.js";
import { modelFailureOf } from "../providers/errors.js";
import type { Querier } from "../state/db.js";
import { clearPause, pauseOwnerOf, recordPause, readRunCredentialState, type PauseOwner } from "../state/paused-work.js";
import type { ProjectView, ProjectViewFailure } from "../workspace/project-view.js";
import { DEFAULT_SHOW_WAIT_AFTER_MS, IN_PLACE_POLL_MS, joinInPlaceWait, type InPlaceLook, type InPlaceWait } from "./wait-in-place.js";

/** The delays of the timer of an outage: 1, 5, 15, and 30 minutes. After that, the timer keeps the last delay with no end. */
export const DEFAULT_PAUSE_RETRY_DELAYS_MS: readonly number[] = [60_000, 300_000, 900_000, 1_800_000];

/**
 * One wait of the state `paused`, in seconds. The wait loops on it. A stop in the process of the turn leaves its
 * `recv` behind, and that `recv` polls no longer than this.
 */
const PAUSED_WAIT_SECONDS = 60 * 60;

const FIRST_OUTAGE_DELAY_MS = 5_000;
const LAST_OUTAGE_DELAY_MS = 60_000;
/** The attempts of the first minute. */
const SHORT_OUTAGE_ATTEMPTS = 12;

/**
 * The delay before the next attempt of a workflow that waits out an outage where it can record no pause. An attempt is a
 * cheap read, thus the delays are shorter than those of the pause of a model request. After the first minute, the random
 * part keeps the workflows of a restart from one common attempt.
 */
export function outageDelayMs(attempt: number, random: () => number = Math.random): number {
    if (attempt < SHORT_OUTAGE_ATTEMPTS) return FIRST_OUTAGE_DELAY_MS;
    const longest = Math.min(LAST_OUTAGE_DELAY_MS, FIRST_OUTAGE_DELAY_MS * 2 ** (attempt - SHORT_OUTAGE_ATTEMPTS + 1));
    return longest * (0.5 + random() / 2);
}

/** The message that ends a wait. */
export const RESUME_MESSAGE = { kind: "resume" } as const;

/** The message that moves a wait in `retrying` to `paused`: the work waits for a resume, and the timer stops. */
export const HOLD_MESSAGE = { kind: "hold" } as const;

const ResumeMessageSchema = z.object({ kind: z.literal("resume") });
const HoldMessageSchema = z.object({ kind: z.literal("hold") });

/** The topic of the resume message of one pause. Each pause has its own topic, thus a late message never ends a later pause. */
export function pauseTopic(pauseId: string): string {
    return `pause:${pauseId}`;
}

/** Why a failure pauses the work, and if time repairs it. The cause `host` alone does not tell: it names an outage and a refusal. */
export type PauseReason = { readonly cause: PauseCause; readonly timeRepairs: boolean };

const personRepairs = (cause: PauseCause): PauseReason => ({ cause, timeRepairs: false });
const timeRepairs = (cause: PauseCause): PauseReason => ({ cause, timeRepairs: true });

/** The pause that a failure starts, or `undefined` for a failure that no person or time can repair. */
export function pauseReasonOf(failure: unknown): PauseReason | undefined {
    if (isTurnCredentialMissing(failure)) return personRepairs({ kind: "credential" });
    if (failure instanceof CredentialSignInNeeded) return personRepairs({ kind: "sign-in", target: failure.need.target, owner: failure.need.owner });
    const hostFailure = fatalHostFailureOf(failure);
    if (hostFailure instanceof AccessRefused) return hostFailure.suspend ? personRepairs({ kind: "host", reason: hostFailure.reason }) : undefined;
    if (hostFailure instanceof HostOutage) return timeRepairs({ kind: "host", reason: hostFailure.code });
    if (hostFailure !== undefined) return personRepairs({ kind: "credential" });
    const model = modelFailureOf(failure);
    switch (model.kind) {
        case "billing":
            return personRepairs({ kind: "host", reason: model.reason });
        case "credential":
            return personRepairs({ kind: "credential" });
        case "outage":
            return timeRepairs(model.host === undefined ? { kind: "outage" } : { kind: "host", reason: model.host });
        case "other":
            return undefined;
    }
}

/** The work that a pause belongs to, and where the part of the pause goes. */
export type PauseScope = PauseOwner & {
    readonly pool: Querier & Connectable;
    /** The turn id, the run id, or the id of the profile workflow. A sub-agent names its turn, and a step its run. */
    readonly workId: string;
    readonly workKind: WorkKind;
    /** What waits in this workflow. */
    readonly waiter: PauseWaiter;
    readonly threadId?: string;
    /**
     * The user id of the person of the work: the user of the turn for a turn and its sub-agents, and the
     * `identity.user` of the run session for a run, a step, a lease, and a profile.
     */
    readonly userId: string | null;
    /** Writes the part of the pause to the stream of the work. */
    readonly emit: (part: PausePart) => Promise<void>;
    /** The delays of the timer of an outage. The last delay repeats with no end. Absent: {@link DEFAULT_PAUSE_RETRY_DELAYS_MS}. */
    readonly retryDelaysMs?: readonly number[];
    /**
     * The run credential of a run or a profile. A wait for a person suspends it, and the row keeps the run session
     * for the renewal at the resume. Absent for a turn, whose credential comes with the person who resumes it.
     */
    readonly run?: { readonly session: RunSession; readonly authorizer: RunAuthorizer };
    /**
     * False for work that no person can resume, for example the profile of a source: a cause that needs a person gives
     * no wait, and only the timer of an outage waits. Absent: true.
     */
    readonly resumable?: boolean;
    /** The time after which the list of the work shows a wait in place. Absent: {@link DEFAULT_SHOW_WAIT_AFTER_MS}. */
    readonly showWaitAfterMs?: number;
    readonly logger?: Logger;
};

export type WorkPause = {
    /**
     * Wait out a failure. `attempt` is the count of timer retries of this pause so far. `undefined`: the failure has
     * no cause, the code runs where no wait is possible, outside a workflow or inside a step, or the cause needs a
     * person and the work is not resumable.
     */
    readonly afterFailure: (failure: unknown, attempt: number, signal?: AbortSignal) => Promise<PauseEnd | undefined>;
    /** Wait for a person to repair a cause, for example a gate refusal with the suspend flag. `undefined` where no wait is possible. */
    readonly forCause: (cause: PauseCause, attempt: number, signal?: AbortSignal) => Promise<PauseEnd | undefined>;
    /**
     * Wait out a failure of the host in a place that records nothing: a replay, or a step. After a refused credential,
     * wait while a pause of the work holds the run credential suspended. After an outage, wait until the next attempt.
     * `attempt` is the count of the outages in a row before this one. False: nothing waited, because no pause held the
     * credential.
     * A cancel of the waiting workflow ends the wait with the cancellation error of DBOS, and the abort signal ends the
     * wait for an outage.
     * The wait calls no function of DBOS: each one takes a function id and breaks a replay, and a step cannot call one.
     */
    readonly waitOut: (failure: HostFailure, attempt: number, signal?: AbortSignal) => Promise<boolean>;
    /**
     * Run reads of the host that {@link WorkPause.waitOut} waits for. It first continues a wait that an earlier process
     * left, thus work that a person held reads nothing before the resume, also after a restart. At the end, the list shows
     * the work with no wait. An abort during the hold throws its reason.
     */
    readonly inPlace: <T>(reads: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
};

/** What a read of the host needs in a place that records no pause. */
export type InPlacePause = Pick<WorkPause, "waitOut" | "inPlace">;

/** What a build of an agent and a loop need from the pause of their work. */
export type BuildPause = Pick<WorkPause, "afterFailure"> & InPlacePause;

const STOPPED = Symbol("stopped");

/** Settles when the signal aborts, and never when there is no signal. */
function stopOf(signal: AbortSignal | undefined): Promise<typeof STOPPED> {
    return new Promise((resolve) => {
        if (signal === undefined) return;
        if (signal.aborted) resolve(STOPPED);
        else signal.addEventListener("abort", () => resolve(STOPPED), { once: true });
    });
}

async function waitForMessage(topic: string, delayMs: number | undefined, signal: AbortSignal | undefined): Promise<PauseEnd | "hold"> {
    const stopped = stopOf(signal);
    if (delayMs !== undefined) {
        // DBOS records the deadline of the timeout at the first call, thus a recovery waits until the same time.
        const message = await Promise.race([DBOS.recv<unknown>(topic, Math.ceil(delayMs / 1000)), stopped]);
        if (message === STOPPED) return "abort";
        if (HoldMessageSchema.safeParse(message).success) return "hold";
        return ResumeMessageSchema.safeParse(message).success ? "resume" : "retry";
    }
    for (;;) {
        const message = await Promise.race([DBOS.recv<unknown>(topic, PAUSED_WAIT_SECONDS), stopped]);
        if (message === STOPPED) return "abort";
        if (ResumeMessageSchema.safeParse(message).success) return "resume";
    }
}

/** The pause of the work of one workflow body. */
export function workPause(scope: PauseScope): WorkPause {
    const log = (scope.logger ?? createNoopLogger()).named("pause");
    const delays = scope.retryDelaysMs ?? DEFAULT_PAUSE_RETRY_DELAYS_MS;

    const waitFor = async ({ cause, timeRepairs }: PauseReason, attempt: number, signal?: AbortSignal): Promise<PauseEnd | undefined> => {
        const workflowId = DBOS.workflowID;
        if (!DBOS.isInWorkflow() || DBOS.isInStep() || workflowId === undefined) return undefined;
        if (signal?.aborted === true) return "abort";
        // An outage ends without a person, thus its timer never stops. An empty schedule sends it to `paused` at once.
        const delayMs = timeRepairs ? (delays[attempt] ?? delays.at(-1)) : undefined;
        const state = delayMs === undefined ? "paused" : "retrying";
        if (state === "paused" && scope.resumable === false) return undefined;
        const pauseId = await DBOS.randomUUID();
        const pausedAtMs = await DBOS.now();
        const pausedAt = new Date(pausedAtMs).toISOString();
        const retryAt = delayMs === undefined ? undefined : new Date(pausedAtMs + delayMs).toISOString();
        const topic = pauseTopic(pauseId);
        const work = { workId: scope.workId, workKind: scope.workKind, waiter: scope.waiter };
        await DBOS.runStep(
            async () =>
                unwrapOrThrow(
                    await recordPause(scope.pool, {
                        workflowId,
                        ...work,
                        ...pauseOwnerOf(scope),
                        threadId: scope.threadId,
                        userId: scope.userId,
                        state,
                        cause,
                        attempt,
                        retryAt,
                        topic,
                        pausedAt,
                        runSession: scope.run?.session,
                    }),
                ),
            { name: "pause.record" },
        );
        // Only a person ends a wait in `paused`, thus the credential stops until the renewal of the resume.
        const suspendCredential = async (stepName: string): Promise<void> => {
            const run = scope.run;
            if (run === undefined) return;
            await DBOS.runStep(
                () => deliverNotice(log.with({ workflowId }), "RunAuthorizer.suspend", run.authorizer.suspend(run.session, `paused:${cause.kind}`)),
                { name: stepName },
            );
        };
        if (state === "paused") await suspendCredential("pause.suspend");
        await scope.emit({ type: "data-pause", id: workflowId, ...work, state, cause, pausedAt, attempt, retryAt });
        log.warn("work paused", { workflowId, ...work, state, cause: cause.kind, attempt });

        let end: PauseEnd;
        const untrack = trackWorkPaused({ workKind: scope.workKind });
        try {
            const waited = await waitForMessage(topic, delayMs, signal);
            if (waited === "hold") {
                // A person held the work: the timer stops, and the work waits for a resume.
                await DBOS.runStep(
                    async () =>
                        unwrapOrThrow(
                            await recordPause(scope.pool, {
                                workflowId,
                                ...work,
                                ...pauseOwnerOf(scope),
                                threadId: scope.threadId,
                                userId: scope.userId,
                                state: "paused",
                                cause,
                                attempt,
                                topic,
                                pausedAt,
                                runSession: scope.run?.session,
                            }),
                        ),
                    { name: "pause.hold" },
                );
                await suspendCredential("pause.hold.suspend");
                await scope.emit({ type: "data-pause", id: workflowId, ...work, state: "paused", cause, pausedAt, attempt });
                log.info("work held", { workflowId, ...work, attempt });
                const held = await waitForMessage(topic, undefined, signal);
                end = held === "hold" ? "resume" : held;
            } else {
                end = waited;
            }
        } finally {
            untrack();
        }

        // The time is read inside the step, thus a recovery replays the recorded time and the end keeps one time.
        // The replayed step output is `undefined` when the recorded step has no time.
        const endedAt: string | undefined = await DBOS.runStep(
            async () => {
                unwrapOrThrow(await clearPause(scope.pool, workflowId));
                return new Date().toISOString();
            },
            { name: "pause.clear" },
        );
        await scope.emit({ type: "data-pause", id: workflowId, ...work, state: "running", cause, pausedAt, endedAt, end });
        log.info("pause ended", { workflowId, ...work, end });
        return end;
    };

    const reportOutage = (failure: unknown): void => {
        log.error("work waits for the end of an outage", {
            code: "work_outage",
            workflowId: DBOS.workflowID,
            workId: scope.workId,
            workKind: scope.workKind,
            waiter: scope.waiter,
            ...log.errorFields(failure),
        });
    };

    const waitingWorkflow = (): string => {
        const workflowId = DBOS.workflowID;
        if (workflowId === undefined) throw new Error("Only a workflow waits out a failure of the host.");
        return workflowId;
    };

    const joinWait = (workflowId: string): InPlaceWait =>
        joinInPlaceWait(
            scope.pool,
            {
                workflowId,
                workId: scope.workId,
                workKind: scope.workKind,
                waiter: scope.waiter,
                ...pauseOwnerOf(scope),
                threadId: scope.threadId,
                userId: scope.userId,
            },
            scope.showWaitAfterMs ?? DEFAULT_SHOW_WAIT_AFTER_MS,
        );

    const leaveWait = async (wait: InPlaceWait, workflowId: string): Promise<void> => {
        const cleared = await wait.end();
        if (cleared.isErr()) log.warn("the row of a wait that ended stays", { workflowId, op: cleared.error.op, ...log.errorFields(cleared.error.cause) });
    };

    /**
     * Poll until the wait ends. `look`: the look at the row of a wait for an outage, absent for a wait for the renewal of
     * the credential. False: nothing waited.
     */
    const pollInPlace = async (
        workflowId: string,
        look: ReturnType<InPlaceWait["look"]> | undefined,
        until: number,
        signal: AbortSignal | undefined,
    ): Promise<boolean> => {
        const ids = { workflowId, workId: scope.workId, waiter: scope.waiter };
        let readFails = false;
        for (let waited = look !== undefined; ; waited = true) {
            const row = look === undefined ? ok<InPlaceLook>("wait") : await look();
            // A stop cancels the workflow before it deletes the row. Thus the state comes after the look: a row that a stop
            // deleted reads as no hold, and the state then ends the wait.
            const read = await readRunCredentialState(scope.pool, { workflowId, workId: scope.workId });
            if (read.isOk() && !read.value.live) throw new DBOSErrors.DBOSWorkflowCancelledError(workflowId);
            if (signal?.aborted === true) return waited;
            if (read.isOk() && row.isOk() && row.value === "go") return true;
            const held = row.isOk() && row.value === "held";
            const failed = read.isErr() ? read.error : row.isErr() ? row.error : undefined;
            if (read.isOk() && failed === undefined) {
                if (!read.value.suspended && !held && Date.now() >= until) return waited;
                if (!waited && read.value.suspended) log.info("a workflow waits for the renewal of its credential", ids);
            } else if (failed !== undefined && !readFails) {
                // The wait can take days, thus a failed read does not end it. One record for each outage, because the wait reads often.
                log.warn("a read of the wait failed, and the wait goes on", { ...ids, ...log.errorFields(failed.cause), op: failed.op });
            }
            readFails = failed !== undefined;
            const left = until - Date.now();
            const step = left > 0 ? Math.min(left, IN_PLACE_POLL_MS) : IN_PLACE_POLL_MS;
            // The abort of the signal is the one rejection of the sleep, and the loop reads the signal.
            await sleep(step, undefined, { ref: false, signal }).catch(() => undefined);
        }
    };

    return {
        afterFailure: async (failure, attempt, signal) => {
            const reason = pauseReasonOf(failure);
            if (reason === undefined) return undefined;
            const canWait = DBOS.isInWorkflow() && !DBOS.isInStep() && signal?.aborted !== true;
            if (reason.timeRepairs && attempt === 0 && canWait) reportOutage(failure);
            return waitFor(reason, attempt, signal);
        },
        forCause: (cause, attempt, signal) => waitFor(personRepairs(cause), attempt, signal),
        waitOut: async (failure, attempt, signal) => {
            const workflowId = waitingWorkflow();
            if (!(failure instanceof HostOutage)) return await pollInPlace(workflowId, undefined, 0, undefined);
            if (attempt === 0 && signal?.aborted !== true) reportOutage(failure);
            const until = Date.now() + outageDelayMs(attempt);
            const wait = joinWait(workflowId);
            try {
                return await pollInPlace(workflowId, wait.look({ retryAtMs: until, code: failure.code }), until, signal);
            } finally {
                await leaveWait(wait, workflowId);
            }
        },
        inPlace: async (reads, signal) => {
            const workflowId = waitingWorkflow();
            const wait = joinWait(workflowId);
            try {
                const look = wait.look();
                const row = await look();
                if (row.isErr() || row.value === "held") {
                    await pollInPlace(workflowId, look, 0, signal);
                    signal?.throwIfAborted();
                }
                return await reads();
            } finally {
                await leaveWait(wait, workflowId);
            }
        },
    };
}

/**
 * Wait out a gate refusal with the suspend flag, in the body of a workflow. The body calls the gate again after the
 * wait. A gate inside a workflow body can always wait, thus no wait is a defect of the call site.
 */
export async function pauseAtGate(pause: WorkPause, reason: string, signal?: AbortSignal): Promise<PauseEnd> {
    const end = await pause.forCause({ kind: "host", reason }, 0, signal);
    if (end === undefined) throw new Error("A gate refusal with the suspend flag cannot wait outside the body of a workflow.");
    return end;
}

/** Run a read of the host. A failure of the host is a value, because the caller can wait it out. */
async function orHostFailure<T>(attempt: () => Promise<T>): Promise<T | HostFailure> {
    try {
        return await attempt();
    } catch (failure) {
        const hostFailure = hostFailureOf(failure);
        if (hostFailure === undefined) throw failure;
        return hostFailure;
    }
}

/**
 * Go on from the outcome of a read of the host, in a place that records no pause: wait out each failure of the host,
 * and read again. A resume or a new pause can come between a refusal and the read of the pauses, thus only two
 * refusals with no pause after each of them fail. With no pause of the work, the first failure fails.
 */
async function throughHostFailures<T>(pause: InPlacePause | undefined, attempt: () => Promise<T>, first: T | HostFailure, signal?: AbortSignal): Promise<T> {
    let outcome = first;
    let outages = 0;
    for (let waited = true; outcome instanceof HostOutage || outcome instanceof CredentialRefused;) {
        if (pause === undefined) throw outcome;
        const waitedBefore = waited;
        waited = await pause.waitOut(outcome, outages, signal);
        if (outcome instanceof HostOutage) outages += 1;
        else if (waited) outages = 0;
        if (signal?.aborted === true || (!waited && !waitedBefore)) throw outcome;
        outcome = await orHostFailure(attempt);
    }
    return outcome;
}

/**
 * A read of the host of work that starts, for example a step. An outage of the host, and a pause of the run that holds
 * the run credential suspended, make the read wait. The call is inside a recorded step: a crash runs the step again,
 * and the body gets no operation and no pause of its own.
 */
export async function readWhenHostAnswers<T>(pause: InPlacePause | undefined, read: () => Promise<T>): Promise<T> {
    const reads = async (): Promise<T> => await throughHostFailures(pause, read, await orHostFailure(read));
    return pause === undefined ? await reads() : await pause.inPlace(reads);
}

/**
 * A read of the host in the body of a workflow that no step records: a recovery reads again. Only an outage makes it
 * wait, in place, and each other failure fails it at once. An abort ends the wait with the reason of the signal.
 */
export async function readAfterOutage<T>(pause: InPlacePause | undefined, read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (pause === undefined) return await read();
    return await pause.inPlace(async () => {
        for (let outages = 0; ; outages += 1) {
            let outage: HostFailure | undefined;
            try {
                const value = await read();
                if (outages > 0) signal?.throwIfAborted();
                return value;
            } catch (failure) {
                // A stop during a read after an outage is a stop of the wait, however that read ends.
                if (outages > 0) signal?.throwIfAborted();
                outage = hostFailureOf(failure);
                if (!(outage instanceof HostOutage)) throw failure;
            }
            await pause.waitOut(outage, outages, signal);
            signal?.throwIfAborted();
        }
    }, signal);
}

/** The project view of work that starts, through {@link readWhenHostAnswers}. */
export async function viewWhenHostAnswers(pause: InPlacePause | undefined, read: () => ResultAsync<ProjectView, ProjectViewFailure>): Promise<ProjectView> {
    return await readWhenHostAnswers(pause, async () => {
        const view = await read();
        const hostFailure = view.isErr() && view.error.kind === "port_failed" ? hostFailureOf(view.error.cause) : undefined;
        if (hostFailure !== undefined) throw hostFailure;
        return unwrapOrThrow(view);
    });
}

/** The outcome of one build, as the step `agent.credential` records it. `null`: the build passed. */
type BuildCheck = { readonly failed: "credential" } | { readonly failed: "outage"; readonly code: string } | { readonly need: SignInNeed } | null;

function checkOf(built: AgentBuild<unknown> | HostFailure): BuildCheck {
    if (built instanceof HostOutage) return { failed: "outage", code: built.code };
    if (built instanceof CredentialRefused) return { failed: "credential" };
    return "need" in built ? { need: built.need } : null;
}

function failureOfCheck(check: Exclude<BuildCheck, null>, built: unknown): Error {
    if ("need" in check) return new CredentialSignInNeeded(check.need);
    // A replay can build with a different outcome than the recorded one.
    if (check.failed === "outage") return built instanceof HostOutage ? built : new HostOutage(undefined, { code: check.code });
    return built instanceof CredentialRefused ? built : new CredentialRefused();
}

/**
 * Build an agent in the body of a workflow. A failure of the host pauses the work: a refused credential
 * (`CredentialRefused`) with the cause `credential`, and an outage (`HostOutage`) with the cause `host` and its code. A build that
 * gives a need pauses the work with the cause `sign-in`. After the wait, the agent is built again. A step records the
 * result of the check, thus a replay takes the same path. Outside the body of a workflow, or with no pause, the build
 * runs once, and a need fails it.
 */
export async function buildPausing<T>(args: {
    readonly pause: BuildPause | undefined;
    readonly signal: AbortSignal;
    readonly build: () => Promise<AgentBuild<T>>;
}): Promise<T> {
    const { pause, signal, build } = args;
    if (pause === undefined || !DBOS.isInWorkflow() || DBOS.isInStep()) return agentOrThrow(await build());
    for (let attempt = 0; ;) {
        const outcome = await pause.inPlace(async (): Promise<{ readonly agent: T } | { readonly failure: Error }> => {
            const built = await orHostFailure(build);
            const check = await DBOS.runStep(() => Promise.resolve(checkOf(built)), { name: "agent.credential" });
            // Only a replay passes the check with a failure: the build passed before the restart, and the host fails it now.
            if (check === null) return { agent: agentOrThrow(await throughHostFailures(pause, build, built, signal)) };
            return { failure: failureOfCheck(check, built) };
        }, signal);
        if ("agent" in outcome) return outcome.agent;
        const end = await pause.afterFailure(outcome.failure, attempt, signal);
        if (end === undefined || end === "abort") throw outcome.failure;
        attempt = end === "retry" ? attempt + 1 : 0;
    }
}
