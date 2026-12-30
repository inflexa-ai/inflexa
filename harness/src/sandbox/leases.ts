/**
 * The sandbox module (sandbox-leases spec). A consumer holds a sandbox through a lease, and the module owns each
 * machine: the admission, the spawn, the replacement, the idle removal, and the teardown.
 *
 * A lease is a durable object, and its row in `cortex_sandbox_leases` holds it. Its mailbox orders the start of a
 * machine, the test for idleness, and the release. The grant compares each lease with one budget, thus one lock over
 * the table orders it, and the consumer waits for it outside the mailbox. The sweep of the reconciler finds the leases
 * whose owner ended, the idle leases, and the machines that outlived their lease.
 *
 * A machine of a lease is replaceable. The state of a lease is its files, the exec records in its records
 * directory, and the checkpoints of its consumer. Thus the module removes the machine of an idle lease, and the
 * lease gives back its grant: a paused consumer holds no capacity. The next exec asks for the grant again at the
 * front of the queue, and then it gets a new machine.
 */

import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, Error as DBOSErrors, type DBOSClient } from "@dbos-inc/dbos-sdk";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { SpawnSession } from "../auth/types.js";
import { AccessRefused, CredentialRefused, HostOutage } from "../catalog/sign-in.js";
import { clampResources, type ResourcePolicy, type ResourceSpec } from "../config/resource-limits.js";
import type { PauseEnd, PausePart, PauseWaiter, WorkKind } from "../contracts/chat-parts.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable } from "../lib/db-result.js";
import { passGate } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { recordLeaseWait, recordMachineReplaced, recordMachineStart, type MachineReplacementCause } from "../lib/metrics.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import { readBodyUpTo } from "../lib/read-body.js";
import { unwrapOrThrow } from "../lib/result.js";
import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { DurableObject, methodIdPrefix, registerObject, throwIfCanceled } from "../runtime/mailbox.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import type { Querier } from "../state/db.js";
import { clearPauses, pauseOwnerOf, queryPausesOfWork, type PauseRecord } from "../state/paused-work.js";
import {
    activeLease,
    clearIdleMachine,
    clearMachine,
    leasesOfOwner,
    leasesOwnedBy,
    machineNamesOfKey,
    nameMachine,
    readLease,
    releaseLease,
    requestLease,
    setMachine,
    touchLease,
    tryGrant,
    wakeIdleLease,
    type LeaseOwner,
    type LeaseOwnerId,
    type LeaseRecord,
} from "../state/sandbox-leases.js";
import { readWhenHostAnswers, workPause, type InPlacePause } from "../workflows/pause.js";
import { DEFAULT_WAIT_TIMES, type WaitTimes } from "../workflows/wait-in-place.js";
import type { ResolveWorkspaceRoot } from "../workspace/paths.js";
import type { ResolveProjectView } from "../workspace/project-view.js";
import type { SandboxClient } from "./client.js";
import { noteExecOutcome, summarizeExec } from "./exec-outcome.js";
import { ACCESS_VALID_MS, leaseStepExecId, type ExecAccess } from "./exec.js";
import { keyedSandboxIdentity } from "./identity.js";
import { syntheticFailureReason } from "./liveness.js";
import { LEASE_OBJECT, leaseIdPrefix, leaseRecordsDirOf, leaseRecordTail, newLeaseId, withoutLeaseIds } from "./lease-names.js";
import { readMountsOf } from "./read-mounts.js";
import { registerSandboxReconciler } from "./reconciler.js";
import { SandboxFailure } from "./sandbox-error.js";
import type {
    ConfirmAccess,
    ConfirmStart,
    ExecEmit,
    ExecRequest,
    ExecResult,
    ResolveReadVolume,
    SandboxReadMounts,
    SandboxRef,
    ToolchainSource,
} from "./types.js";

/** The poll of a consumer that waits for its grant. */
const GRANT_POLL_MS = 1_000;

export const DEFAULT_IDLE_PERIOD_MS = 15 * 60_000;

/** The timeout of a command that gives none. A step has no deadline of its own, thus each command has one. */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 3600;

/** The time that the poll of an exec waits past the timeout of its command, for the last result. */
const POLL_GRACE_MS = 120_000;

const HEALTH_TIMEOUT_MS = 10_000;

/**
 * The health answer of sandbox-server. An image that predates the count answers with no count, and the module then
 * reads the machine as busy: an idle removal on a guess could stop a command that runs.
 */
/** The most that the host reads of a health answer. */
const MAX_HEALTH_BYTES = 64 * 1024;
const HealthSchema = z.object({ runningExecs: z.number().int().nonnegative().optional() });

/** Why the lease needs a new machine after a synthetic failure. `undefined`: the machine still runs. */
function replacementCauseOf(reason: string): MachineReplacementCause | undefined {
    switch (reason) {
        case "sandbox-oom-killed":
            return "oom";
        case "sandbox-disk-full":
            return "disk";
        case "sandbox-dead":
        case "sandbox-no-exec-token":
            return "dead";
        default:
            return undefined;
    }
}

/** The spawn settings of a consumer, beside the size. */
export type LeaseSpawnSpec = {
    readonly image?: string;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly readOnly?: boolean;
    readonly writableTail?: string;
};

/** Who holds a lease, and where its pause and its parts go. */
export type LeaseBinding = {
    /** The key of the lease. A tool gives the id of its workflow. */
    readonly leaseKey: string;
    /** The spawn session of a run step or of a data profile. It goes into the input of the method that starts a machine. */
    readonly session: SpawnSession;
    /**
     * The host root of the profile tree of the index root of an index root scope, `{root of the index root}/profile`.
     * The lease row records it, because the module removes the exec records of the lease from it with no session. A lease of an analysis scope resolves the root of its analysis, and it gives none.
     */
    readonly indexRootPath?: string;
    /** The work of the consumer. A pause at the label gate belongs to it. */
    readonly work: { readonly kind: WorkKind; readonly id: string };
    /** The pause of the work. An exec waits out an outage of the host with it. */
    readonly pause: InPlacePause;
    readonly spawn?: LeaseSpawnSpec;
    /** Writes a part to the stream of the consumer. A wait mirrors the pause at the label gate through it. */
    readonly emit?: (part: PausePart) => Promise<void>;
    /**
     * Shows an exec that waits for a machine, for example after the idle removal: `waiting` before the wait, with
     * the size of the lease, and `ready` when the machine runs. The agent sees no change but the time of its call.
     */
    readonly onSandboxWait?: (wait: SandboxWait) => Promise<void>;
};

/** `invocationId`: the tool call of the exec that waits, when a tool call runs it. */
export type SandboxWait = { readonly invocationId: string | undefined } & (
    | { readonly state: "waiting"; readonly size: ResourceSpec }
    | { readonly state: "ready" }
);

export type AcquireOutcome =
    | { readonly kind: "granted"; readonly size: ResourceSpec }
    | { readonly kind: "refused"; readonly reason: string }
    | { readonly kind: "failed"; readonly detail: string };

/** An exec found no lease that can run it. `detail` says why, for a lease that ended. */
export type NoLease = { readonly kind: "no_lease"; readonly detail?: string };

/** A lease bound to its consumer. A tool holds one, and gives the size and the command only. */
export type BoundLease = {
    acquire(size: ResourceSpec): Promise<AcquireOutcome>;
    release(): Promise<void>;
    /** `invocationId`: the tool call that runs the exec. A wait for a machine shows under it. */
    exec(request: ExecRequest, emit: ExecEmit, invocationId?: string): Promise<Result<ExecResult, NoLease>>;
};

export type SandboxLeases = {
    readonly toolchainSource: ToolchainSource;
    bind(binding: LeaseBinding): BoundLease;
    release(leaseKey: string): Promise<void>;
    /**
     * End each lease of the given owner workflows, and do not wait for the end. A host that cancels work calls it, thus
     * the machines go now and not at the next sweep.
     */
    releaseOwnedBy(ownerWorkflowIds: readonly string[]): Promise<void>;
    /**
     * Whether a sandbox of the owner, or of one lease of it, can still read and write its files. A host asks before
     * it deletes them, and it stops the work first: a later acquire can start a machine after the answer.
     */
    hasLiveSandbox(of: LeaseOwnerId & { readonly leaseKey?: string }): Promise<boolean>;
};

export type SandboxLeasesConfig = {
    /** The application pool, which holds the lease table and the pause rows. */
    readonly pool: Querier & Connectable;
    readonly client: SandboxClient;
    /** The budget of the grant. Absent: each lease gets its grant at once. */
    readonly resourcePolicy?: ResourcePolicy;
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** The view of the session of a lease, which decides the sources and the other analyses that a machine mounts. */
    readonly resolveProjectView: ResolveProjectView;
    /** The volume of the host that takes the place of the sources and the other analyses. Kubernetes only. */
    readonly resolveReadVolume?: ResolveReadVolume;
    /** Confirms each machine while it starts. Absent: a start ends only with the machine or at its limit. Kubernetes only. */
    readonly confirmStart?: ConfirmStart;
    /** Confirms the access of each command. Absent: each command runs to its end. */
    readonly confirmAccess?: ConfirmAccess;
    readonly runAuthorizer: RunAuthorizer;
    /** Default {@link DEFAULT_IDLE_PERIOD_MS}. */
    readonly idlePeriodMs?: number;
    readonly pauseRetryDelaysMs?: readonly number[];
    readonly waitTimes?: WaitTimes;
    readonly logger?: Logger;
    /** The DBOS client of the mailbox. */
    readonly dbosClient: () => Promise<DBOSClient>;
    /** The clock of the confirmations of the host. Defaults to `Date.now`. */
    readonly nowMs?: () => number;
    /** The fetch of the health probe. Defaults to `globalThis.fetch`. */
    readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
};

type StartInput = Pick<LeaseBinding, "session" | "work" | "spawn"> & {
    /** The wait of an acquire for its grant, for the metric. An exec that starts a machine again gives none. */
    readonly waitedMs?: number;
};

/** The machine itself is only in the lease table, because its exec token must not go into the ledger of the workflows. */
type StartOutcome = { readonly kind: "ready" } | { readonly kind: "refused"; readonly reason: string } | { readonly kind: "failed"; readonly detail: string };

/** `suspended` and `outage`: the host refused the machine, and a person or time repairs it. */
type SpawnOutcome =
    | StartOutcome
    | { readonly kind: "suspended"; readonly reason: string }
    | { readonly kind: "outage"; readonly reason: string; readonly code?: string };
type SpawnFailure = Exclude<SpawnOutcome, { readonly kind: "ready" }>;

/** The answer of the access gate to one question. */
type AccessAnswer =
    | { readonly kind: "confirmed" }
    | { readonly kind: "outage"; readonly code: string }
    | { readonly kind: "refused"; readonly refusal: AccessRefused | CredentialRefused };

function sameSize(a: ResourceSpec, b: ResourceSpec): boolean {
    return a.cpu === b.cpu && a.memoryGb === b.memoryGb && (a.gpu?.count ?? 0) === (b.gpu?.count ?? 0);
}

/** The owner of the lease of a binding: the analysis of its scope, or the index root of its scope with its profile root. */
function leaseOwnerOf(binding: LeaseBinding): LeaseOwner {
    const scope = binding.session.scope;
    if (scope.kind === "analysis") return { analysisId: scope.analysisId };
    if (binding.indexRootPath === undefined) {
        throw new Error(`a lease of the index root ${scope.indexRootId} needs the root of the profile tree of the index root`);
    }
    return { indexRootId: scope.indexRootId, rootPath: binding.indexRootPath };
}

/** Run `fn` as a step when the caller is a workflow body, and inline when the caller is a step or no workflow. */
function durably<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return DBOS.isInWorkflow() ? DBOS.runStep(fn, { name }) : fn();
}

export function createSandboxLeases(config: SandboxLeasesConfig): SandboxLeases {
    const logger = (config.logger ?? createNoopLogger()).named("sandbox-leases");
    const { pool, client } = config;
    const idlePeriodMs = config.idlePeriodMs ?? DEFAULT_IDLE_PERIOD_MS;
    const waitTimes = config.waitTimes ?? DEFAULT_WAIT_TIMES;
    const fetchImpl = config.fetch ?? fetch;
    const nowMs = config.nowMs ?? Date.now;

    /** Remove a machine. The sweep removes a machine whose teardown failed, thus nothing leaks for long. */
    const teardownQuietly = async (sandboxId: string): Promise<void> => {
        try {
            await client.teardownById(sandboxId);
        } catch (failure) {
            logger.warn("the teardown of a machine failed", { sandboxId, ...logger.errorFields(failure) });
        }
    };

    // ── The methods of a lease ────────────────────────────────────────

    const waiterOf = ({ work, session }: StartInput): PauseWaiter => {
        switch (work.kind) {
            case "profile":
                return { kind: "profile" };
            case "run":
                return { kind: "step", stepId: session.runFrame.stepId };
            case "turn":
                throw new Error("A chat turn holds no sandbox lease.");
            case "call":
                throw new Error("A background call holds no sandbox lease, because each sandbox tool is inline.");
            default: {
                const exhaustive: never = work.kind;
                throw new Error(`Unknown work kind: ${String(exhaustive)}`);
            }
        }
    };

    /** The trees of a machine, or how the start of the machine ends without them. */
    const readMountsFor = async (lease: LeaseRecord, session: SpawnSession, sandboxId: string): Promise<Result<SandboxReadMounts, SpawnFailure>> => {
        const { leaseId, leaseKey } = lease;
        const ownRoot = lease.analysisId !== undefined ? await config.resolveWorkspaceRoot(lease.analysisId) : lease.rootPath;
        if (config.resolveReadVolume !== undefined) {
            return await passGate("resolveReadVolume", config.resolveReadVolume({ session, leaseKey, sandboxId }))
                .map((volume): SandboxReadMounts => ({ ownRoot, indexRoots: [], siblings: [], volume }))
                .mapErr((refusal): SpawnFailure => {
                    const { kind, reason } = refusal;
                    if (kind === "suspended") return { kind, reason };
                    return kind === "failed" && refusal.transient ? { kind: "outage", reason, code: refusal.code } : { kind: "refused", reason };
                });
        }
        return await readMountsOf(config, session, ownRoot).mapErr((failure): SpawnFailure => {
            logger.warn("the view of the session could not be resolved for a machine", { leaseId, failure: failure.kind });
            return { kind: "failed", detail: "the view of the project of the session could not be resolved" };
        });
    };

    /**
     * Give a granted lease its machine. The name of the machine comes from the workflow id of the method, thus a rerun of
     * the step adopts the machine of the earlier attempt. The row gets the name before the spawn, thus a sweep knows it.
     */
    const spawn = async (leaseId: string, methodId: string, input: StartInput): Promise<SpawnOutcome> => {
        const { session, spawn: spec = {} } = input;
        const lease = unwrapOrThrow(await readLease(pool, leaseId));
        if (lease?.state !== "granted") return { kind: "refused", reason: "released" };
        if (lease.machine !== undefined) return { kind: "ready" };
        const identity = keyedSandboxIdentity(session.runFrame.runId, methodId);
        // An earlier machine of the key can still run a command on the same files, thus each one goes before a new one
        // starts. The names are read before the row takes the new name, thus a failure here forgets none.
        for (const sandboxId of unwrapOrThrow(await machineNamesOfKey(pool, lease.leaseKey))) {
            if (sandboxId === identity.sandboxId) continue;
            try {
                await client.teardownById(sandboxId);
                await client.waitUntilGone(sandboxId);
            } catch (failure) {
                logger.warn("an earlier machine of a lease key could not be removed, thus no new one starts", {
                    leaseId,
                    sandboxId,
                    ...logger.errorFields(failure),
                });
                return { kind: "failed", detail: `the earlier sandbox ${sandboxId} could not be removed, and two sandboxes must not share the same files` };
            }
        }
        if (!unwrapOrThrow(await nameMachine(pool, leaseId, identity.sandboxId))) return { kind: "refused", reason: "released" };

        const startedAt = Date.now();
        const readMounts = await readMountsFor(lease, session, identity.sandboxId);
        if (readMounts.isErr()) return readMounts.error;
        const { confirmStart } = config;
        const starting = { session, leaseKey: lease.leaseKey, sandboxId: identity.sandboxId };
        const created = await client.createSandbox(
            session,
            {
                leaseId,
                recordTail: leaseRecordTail(leaseId),
                resources: lease.granted ?? lease.requested,
                image: spec.image,
                extraEnv: spec.extraEnv === undefined ? undefined : { ...spec.extraEnv },
                readOnly: spec.readOnly,
                writableTail: spec.writableTail,
                readMounts: readMounts.value,
                confirmStart: confirmStart && (() => passGate("confirmStart", confirmStart(starting))),
            },
            identity,
        );
        if (created.isErr()) {
            const failure = created.error;
            if (failure.type === "start_refused") {
                const { reason, code } = failure;
                if (failure.suspend) return { kind: "suspended", reason };
                return failure.transient ? { kind: "outage", reason, code } : { kind: "refused", reason };
            }
            return { kind: "failed", detail: new SandboxFailure(failure).message };
        }
        const machine = created.value;
        if (!unwrapOrThrow(await setMachine(pool, leaseId, machine))) {
            await teardownQuietly(machine.sandboxId);
            return { kind: "refused", reason: "released" };
        }
        recordMachineStart({ backend: machine.backend, startMs: Date.now() - startedAt });
        if (input.waitedMs !== undefined) recordLeaseWait({ backend: machine.backend, waitMs: input.waitedMs });
        return { kind: "ready" };
    };

    const end = async (leaseId: string): Promise<void> => {
        const lease = unwrapOrThrow(await readLease(pool, leaseId));
        if (lease === undefined) return;
        unwrapOrThrow(await releaseLease(pool, leaseId));
        if (lease.sandboxId !== undefined) {
            await teardownQuietly(lease.sandboxId);
            // A machine writes until it is gone, and the owner of a released lease reads what it wrote.
            await client.waitUntilGone(lease.sandboxId).catch((failure: unknown) => {
                logger.warn("the machine of a released lease did not go", { leaseId, sandboxId: lease.sandboxId, ...logger.errorFields(failure) });
            });
        }
        if (lease.machine !== undefined) recordMachineReplaced({ cause: "release" });
        await rm(await leaseRecordsDirOf(lease, config.resolveWorkspaceRoot), { recursive: true, force: true });
        logger.info("lease released", { leaseId, ownerWorkflowId: lease.ownerWorkflowId });
    };

    const runningExecs = async (machine: SandboxRef): Promise<number | "unreachable"> => {
        try {
            const response = await fetchImpl(`http://${machine.host}:${machine.port}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
            if (!response.ok) return "unreachable";
            const { text, whole } = await readBodyUpTo(response, MAX_HEALTH_BYTES);
            if (!whole) return "unreachable";
            const health = safeParseJsonAs(text, HealthSchema);
            return health.success ? (health.data.runningExecs ?? 1) : 1;
        } catch {
            return "unreachable";
        }
    };

    /** Move a lease that no exec used for the idle period to `idle`, and remove its machine. */
    const removeIdle = async (leaseId: string): Promise<void> => {
        const lease = unwrapOrThrow(await readLease(pool, leaseId));
        if (lease?.state !== "granted") return;
        let cause: MachineReplacementCause = "idle";
        if (lease.machine !== undefined) {
            const running = await runningExecs(lease.machine);
            if (running === "unreachable") {
                const liveness = await client.isAlive(lease.machine).catch(() => undefined);
                if (liveness?.alive !== false) return;
                cause = replacementCauseOf(syntheticFailureReason(liveness.passedLimit)) ?? "dead";
            } else if (running > 0) {
                // A command that runs keeps its machine, also when no host polls it, for example during a restart.
                unwrapOrThrow(await touchLease(pool, leaseId));
                return;
            }
        }
        if (!unwrapOrThrow(await clearIdleMachine(pool, leaseId, idlePeriodMs))) return;
        if (lease.sandboxId !== undefined) await teardownQuietly(lease.sandboxId);
        if (lease.machine !== undefined) recordMachineReplaced({ cause });
    };

    class SandboxLease extends DurableObject {
        /** Start the machine of a granted lease, unless it has one. A start that fails ends the lease. */
        async start(input: StartInput): Promise<StartOutcome> {
            const leaseId = this.objectID;
            const methodId = DBOS.workflowID ?? leaseId;
            try {
                const { session, work } = input;
                const { scope } = session;
                const owner = scope.kind === "analysis" ? { analysisId: scope.analysisId } : { indexRootId: scope.indexRootId };
                const pause = workPause({
                    pool,
                    workId: work.id,
                    workKind: work.kind,
                    waiter: waiterOf(input),
                    ...owner,
                    // An index root has no person who can resume a pause, thus only an outage waits.
                    resumable: scope.kind === "analysis",
                    userId: session.identity.user,
                    // A host reads the stream of the work. The wait of the consumer mirrors the pause into it.
                    emit: () => Promise.resolve(),
                    retryDelaysMs: config.pauseRetryDelaysMs,
                    waitTimes,
                    run: { session, authorizer: config.runAuthorizer },
                    logger,
                });
                for (let attempt = 0; ;) {
                    const spawned = await DBOS.runStep(() => spawn(leaseId, methodId, input), { name: "lease.spawn" });
                    if (spawned.kind === "ready") return spawned;
                    if (spawned.kind === "suspended" || spawned.kind === "outage") {
                        const waited =
                            spawned.kind === "outage"
                                ? await pause.afterFailure(new HostOutage(spawned.reason, { code: spawned.code }), attempt)
                                : await pause.forCause({ kind: "host", reason: spawned.reason }, 0);
                        if (waited !== undefined) {
                            attempt = waited === "retry" ? attempt + 1 : 0;
                            continue;
                        }
                    }
                    await DBOS.runStep(() => end(leaseId), { name: "lease.release" });
                    // The reason of an outage is for the log, and an agent and a person read this one.
                    if (spawned.kind === "outage") return { kind: "refused", reason: new HostOutage().message };
                    return spawned.kind === "suspended" ? { kind: "refused", reason: spawned.reason } : spawned;
                }
            } catch (failure) {
                if (isWorkflowCancellation(failure)) throw failure;
                const release = async (): Promise<void> => {
                    unwrapOrThrow(await clearPauses(pool, [methodId]));
                    await end(leaseId);
                };
                await DBOS.runStep(release, { name: "lease.release" });
                throw failure;
            }
        }

        async release(): Promise<void> {
            await DBOS.runStep(() => end(this.objectID), { name: "lease.release" });
        }

        async tick(): Promise<void> {
            await DBOS.runStep(() => removeIdle(this.objectID), { name: "lease.tick" });
        }
    }

    const mailbox = registerObject(
        SandboxLease,
        { name: LEASE_OBJECT, methods: { start: {}, release: {}, tick: {} }, waitSliceMs: waitTimes.mailboxSliceMs },
        config.dbosClient,
    );

    // ── The consumer ──────────────────────────────────────────────────

    /** The pause of the lease, while its `start` waits for the host. */
    const pauseOf = async (lease: LeaseRecord): Promise<PauseRecord | undefined> => {
        const prefix = methodIdPrefix(LEASE_OBJECT, lease.leaseId);
        return unwrapOrThrow(await queryPausesOfWork(pool, pauseOwnerOf(lease), lease.workId)).find((row) => row.workflowId.startsWith(prefix));
    };

    /**
     * Cancel each `start` of the leases that end. One that waits in a pause holds the mailbox until a resume, thus no release
     * could run. The ledger finds it, because a cancel of the work deletes the row of its pause. A `start` that spawns
     * finds its row released, and removes its own machine.
     */
    const cancelStarts = async (ended: readonly LeaseRecord[]): Promise<void> => {
        if (ended.length === 0) return;
        const dbos = await config.dbosClient();
        const starts = await dbos.listWorkflows({
            objectName: LEASE_OBJECT,
            objectID: ended.map((lease) => lease.leaseId),
            workflowName: "start",
            status: ACTIVE_STATUSES,
            loadInput: false,
            loadOutput: false,
        });
        if (starts.length === 0) return;
        const ids = starts.map((start) => start.workflowID);
        await dbos.cancelWorkflows(ids);
        unwrapOrThrow(await clearPauses(pool, ids));
    };

    const sendRelease = (lease: LeaseRecord): Promise<void> => mailbox.send(lease.leaseId, "release", []);

    registerSandboxReconciler({
        pool,
        sandboxClient: client,
        idlePeriodMs,
        cancelStarts,
        release: sendRelease,
        tick: (lease) => mailbox.send(lease.leaseId, "tick", []),
        logger: config.logger,
    });

    const release = async (leaseKey: string): Promise<void> => {
        const lease = unwrapOrThrow(await activeLease(pool, leaseKey));
        if (lease === undefined) return;
        await cancelStarts([lease]);
        await mailbox.call(lease.leaseId, "release", [], () => cancelStarts([lease]));
    };

    const pausePart = (lease: LeaseRecord, pause: PauseRecord): PausePart => ({
        type: "data-pause",
        id: pause.workflowId,
        workId: lease.workId,
        workKind: lease.workKind,
        waiter: pause.waiter,
        state: pause.state,
        cause: pause.cause,
        pausedAt: pause.pausedAt,
    });

    const detailOf = (failure: unknown, binding: LeaseBinding): string =>
        withoutLeaseIds(errorMessageOf(failure) ?? textOf(failure), leaseIdPrefix(leaseOwnerOf(binding), binding.leaseKey));

    /** How a wait of `start` ended. Its row is gone and does not say it, thus the time of its next try decides. */
    const endOf = ({ state, retryAt }: PauseRecord): PauseEnd =>
        state === "retrying" && retryAt !== undefined && Date.now() >= Date.parse(retryAt) ? "retry" : "resume";

    /** Call `start`, and mirror a pause of it into the stream of the consumer. */
    const start = async (lease: LeaseRecord, binding: LeaseBinding, waitedMs?: number): Promise<StartOutcome> => {
        const { emit, session, work, spawn: spec } = binding;
        let mirrored: PauseRecord | undefined;
        const mirror = async (pause: PauseRecord | undefined, end?: PauseEnd): Promise<void> => {
            if (emit === undefined || (mirrored?.topic === pause?.topic && mirrored?.state === pause?.state)) return;
            // A hold keeps the topic of the wait and changes its state.
            if (mirrored !== undefined && mirrored.topic !== pause?.topic) {
                await emit({ ...pausePart(lease, mirrored), state: "running", endedAt: new Date().toISOString(), end: end ?? endOf(mirrored) });
            }
            if (pause !== undefined) await emit({ ...pausePart(lease, pause), attempt: pause.attempt, retryAt: pause.retryAt });
            mirrored = pause;
        };
        try {
            const outcome = await mailbox.call(lease.leaseId, "start", [{ session, work, spawn: spec, waitedMs }], async () => mirror(await pauseOf(lease)));
            await mirror(undefined);
            return outcome.kind === "failed" ? { kind: "failed", detail: detailOf(outcome.detail, binding) } : outcome;
        } catch (failure) {
            if (failure instanceof DBOSErrors.DBOSAwaitedWorkflowCancelledError) {
                await mirror(undefined, "abort");
                return { kind: "refused", reason: "released" };
            }
            if (failure instanceof DBOSErrors.DBOSWorkflowCancelledError) throw failure;
            await mirror(undefined);
            logger.error("the start of a machine failed", { leaseId: lease.leaseId, ...logger.errorFields(failure) });
            return { kind: "failed", detail: detailOf(failure, binding) };
        }
    };

    /** Wait for the grant of a lease, and then for its machine. An idle lease asks for its grant again. */
    const machineFor = async (lease: LeaseRecord, binding: LeaseBinding, askedAtMs?: number): Promise<StartOutcome> => {
        unwrapOrThrow(await wakeIdleLease(pool, lease.leaseId));
        for (;;) {
            const grant = unwrapOrThrow(await tryGrant(pool, lease.leaseId, config.resourcePolicy?.budget));
            if (grant.kind === "released") return { kind: "refused", reason: "released" };
            if (grant.kind === "granted") return start(lease, binding, askedAtMs === undefined ? undefined : Date.now() - askedAtMs);
            await throwIfCanceled();
            await sleep(GRANT_POLL_MS);
        }
    };

    const acquire = async (binding: LeaseBinding, requested: ResourceSpec): Promise<AcquireOutcome> => {
        const askedAtMs = Date.now();
        const { leaseKey, work } = binding;
        const size = clampResources(requested, client.resourceLimits);
        const ownerWorkflowId = DBOS.workflowID;
        if (ownerWorkflowId === undefined) throw new Error("a sandbox lease is acquired inside a DBOS workflow, and none is active");
        const owner = leaseOwnerOf(binding);
        for (;;) {
            const lease = unwrapOrThrow(await activeLease(pool, leaseKey));
            if (lease === undefined) {
                const leaseId = newLeaseId(owner, leaseKey);
                unwrapOrThrow(
                    await requestLease(pool, { ...owner, leaseId, leaseKey, ownerWorkflowId, workKind: work.kind, workId: work.id, requested: size }),
                );
            } else if (sameSize(lease.requested, size)) {
                const outcome = await machineFor(lease, binding, askedAtMs);
                return outcome.kind === "ready" ? { kind: "granted", size } : outcome;
            } else {
                await release(leaseKey);
            }
        }
    };

    /**
     * The lease of an exec, with its machine. A lease with no machine, for example after the idle removal, first gets
     * one. A `requested` lease that never had a machine has no acquire yet.
     */
    const leaseOfExec = async (
        binding: LeaseBinding,
        invocationId: string | undefined,
    ): Promise<Result<{ readonly lease: LeaseRecord; readonly machine: SandboxRef }, NoLease>> => {
        let waited = false;
        for (;;) {
            const lease = unwrapOrThrow(await activeLease(pool, binding.leaseKey));
            if (lease === undefined || (lease.state === "requested" && lease.sandboxId === undefined)) return err({ kind: "no_lease" });
            // The use is written before the submit, thus the idle removal cannot take the machine of this exec.
            const machine = unwrapOrThrow(await touchLease(pool, lease.leaseId))?.machine;
            if (machine !== undefined) {
                if (waited) await binding.onSandboxWait?.({ state: "ready", invocationId });
                return ok({ lease, machine });
            }
            if (!waited) await binding.onSandboxWait?.({ state: "waiting", size: lease.requested, invocationId });
            waited = true;
            const outcome = await machineFor(lease, binding);
            if (outcome.kind !== "ready") {
                return err({ kind: "no_lease", detail: `the sandbox did not start again: ${outcome.kind === "failed" ? outcome.detail : outcome.reason}` });
            }
        }
    };

    /** The questions of one exec to the access gate of the host. */
    const accessOf = ({ session, pause }: LeaseBinding): ExecAccess | undefined => {
        const { confirmAccess } = config;
        if (confirmAccess === undefined) return undefined;
        let confirmedAtMs = 0;
        const ask = async (): Promise<AccessAnswer> => {
            const askedAtMs = nowMs();
            const asked = await passGate("confirmAccess", confirmAccess(session));
            if (asked.isOk()) {
                confirmedAtMs = askedAtMs;
                return { kind: "confirmed" };
            }
            const { kind, reason } = asked.error;
            if (kind === "failed" && asked.error.transient) return { kind: "outage", code: asked.error.code };
            logger.warn("the host refused the access of a command", { runId: session.runFrame.runId, stepId: session.runFrame.stepId, kind, reason });
            return { kind: "refused", refusal: kind === "credential" ? new CredentialRefused() : new AccessRefused(reason, kind === "suspended") };
        };
        return {
            get confirmedAtMs() {
                return confirmedAtMs;
            },
            check: async () => {
                const answer = await ask();
                if (answer.kind === "refused") throw answer.refusal;
                return answer.kind === "confirmed";
            },
            wait: async () => {
                // The refusal is a value inside the wait. The wait in place asks again after a `CredentialRefused` that it sees,
                // and then the output that the host refused could go out.
                const answer = await readWhenHostAnswers(pause, async () => {
                    const given = await ask();
                    if (given.kind === "outage") throw new HostOutage(undefined, { code: given.code });
                    return given;
                });
                if (answer.kind === "refused") throw answer.refusal;
            },
        };
    };

    /** The machine of an exec that the host confirmed. The wait for a machine can outlast the confirmation. */
    const confirmedLeaseOfExec = async (
        binding: LeaseBinding,
        access: ExecAccess | undefined,
        invocationId: string | undefined,
    ): ReturnType<typeof leaseOfExec> => {
        for (;;) {
            await access?.wait();
            const found = await leaseOfExec(binding, invocationId);
            if (access === undefined || found.isErr() || nowMs() - access.confirmedAtMs < ACCESS_VALID_MS) return found;
        }
    };

    /**
     * End the lease of a command that the host no longer confirms. sandbox-server has no kill route, thus only the end of the
     * machine ends the command. The release repeats until the database answers, because nothing else ends the lease while the
     * work waits in a pause. The sweep repeats a teardown that failed.
     */
    const releaseUnconfirmed = async (leaseKey: string): Promise<void> => {
        for (let attempt = 0; ; attempt += 1) {
            try {
                await throwIfCanceled();
                await release(leaseKey);
                return;
            } catch (failure) {
                if (isWorkflowCancellation(failure)) throw failure;
                if (attempt === 0) logger.error("the release of a lease failed, and it repeats", { leaseKey, ...logger.errorFields(failure) });
                await sleep(waitTimes.outageDelayMs(attempt));
            }
        }
    };

    const exec = async (...args: Parameters<typeof confirmedExec>): ReturnType<typeof confirmedExec> => {
        try {
            return await confirmedExec(...args);
        } catch (failure) {
            // Each failure ends the lease, and not only a refusal: after a lost answer to a submit, the command can run with no
            // more questions to the host. A cancel ends the lease with its owner.
            if (config.confirmAccess !== undefined && !isWorkflowCancellation(failure)) await releaseUnconfirmed(args[0].leaseKey);
            throw failure;
        }
    };

    const confirmedExec = async (binding: LeaseBinding, request: ExecRequest, emit: ExecEmit, invocationId?: string): Promise<Result<ExecResult, NoLease>> => {
        const { leaseKey } = binding;
        const access = accessOf(binding);
        const found = await confirmedLeaseOfExec(binding, access, invocationId);
        if (found.isErr()) return err(found.error);
        const { lease, machine } = found.value;
        const timeoutSeconds = request.timeoutSeconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS;
        const result = await client.exec(
            machine,
            { ...request, timeoutSeconds },
            emit,
            Date.now() + timeoutSeconds * 1000 + POLL_GRACE_MS,
            leaseStepExecId(lease.leaseId),
            access,
        );
        noteExecOutcome(leaseKey, summarizeExec(result));
        const failure = result.syntheticFailure;
        if (failure === undefined) return ok(result);
        const cause = replacementCauseOf(failure.reason);
        if (cause !== undefined) {
            // The row forgets the dead or untokened machine before the exec returns, thus the next exec asks for a new one.
            const lost = unwrapOrThrow(await clearMachine(pool, lease.leaseId, machine.sandboxId));
            if (lost) recordMachineReplaced({ cause });
            logger.warn("the machine of a lease was lost during an exec", {
                leaseKey,
                leaseId: lease.leaseId,
                sandboxId: machine.sandboxId,
                execId: result.execId,
                cause: failure.reason,
            });
        }
        return ok({ ...result, syntheticFailure: { ...failure, memoryLimitGb: lease.requested.memoryGb } });
    };

    const releaseDurably = (leaseKey: string): Promise<void> => durably("sandbox.release", () => release(leaseKey));

    return {
        toolchainSource: client.toolchainSource,
        bind: (binding) => ({
            acquire: (size) =>
                durably("sandbox.acquire", async () => {
                    try {
                        return await acquire(binding, size);
                    } catch (failure) {
                        if (failure instanceof DBOSErrors.DBOSWorkflowCancelledError) throw failure;
                        logger.error("an acquire failed", { leaseKey: binding.leaseKey, ...logger.errorFields(failure) });
                        return { kind: "failed", detail: detailOf(failure, binding) } satisfies AcquireOutcome;
                    }
                }),
            release: () => releaseDurably(binding.leaseKey),
            exec: (request, emit, invocationId) => durably("sandbox.exec", () => exec(binding, request, emit, invocationId)),
        }),
        release: releaseDurably,
        releaseOwnedBy: async (ownerWorkflowIds) => {
            const owned = unwrapOrThrow(await leasesOwnedBy(pool, ownerWorkflowIds));
            await cancelStarts(owned);
            for (const lease of owned) await sendRelease(lease);
        },
        hasLiveSandbox: async ({ leaseKey, ...owner }) => {
            const leases = unwrapOrThrow(await leasesOfOwner(pool, owner, leaseKey));
            if (leases.some((lease) => lease.state === "granted")) return true;
            // The rows come before the list: a machine that goes after the read of its row is still in the list.
            // The prefix finds a machine whose row is gone, and the row finds a machine whose id the migration kept.
            const prefix = leaseIdPrefix(owner, leaseKey);
            const leaseIds = new Set(leases.map((lease) => lease.leaseId));
            return (await client.listManagedSandboxes()).some(({ leaseId }) => leaseId !== null && (leaseIds.has(leaseId) || leaseId.startsWith(prefix)));
        },
    };
}
