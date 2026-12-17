/**
 * The sandbox module (sandbox-leases spec). A consumer holds a sandbox through a lease, and the module owns each
 * machine: the admission, the spawn, the replacement, the idle removal, and the teardown.
 *
 * Each generation of a lease has one lease workflow. A consumer enqueues it through a `DBOSClient`, thus the lease
 * workflow is not a child of the consumer: a cancel, a pause, or a crash of the consumer does not stop it, and its
 * teardown step can always run. The consumer waits for the events of the lease workflow with the same client,
 * because DBOS refuses `recv` and `getEvent` inside a step, and each tool call is a step.
 *
 * A machine of a lease is replaceable. The state of a lease is its files, the exec records in its records
 * directory, and the checkpoints of its consumer. Thus the module removes the machine of an idle lease, and the
 * lease gives back its grant: a paused consumer holds no capacity. The next exec asks for the grant again at the
 * front of the queue, and then it gets a new machine.
 */

import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, Error as DBOSErrors, StatusString, type DBOSClient } from "@dbos-inc/dbos-sdk";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { SpawnSession } from "../auth/types.js";
import { clampResources, type ResourcePolicy, type ResourceSpec } from "../config/resource-limits.js";
import type { PausePart, PauseWaiter, WorkKind } from "../contracts/chat-parts.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { recordLeaseWait, recordMachineReplaced, recordMachineStart, trackLeaseWorkflow, type MachineReplacementCause } from "../lib/metrics.js";
import { unwrapOrThrow } from "../lib/result.js";
import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import type { Querier } from "../state/db.js";
import { pauseOwnerOf, queryPausesOfWork, type PauseRecord } from "../state/paused-work.js";
import {
    activeLease,
    clearIdleMachine,
    leasesOwnedBy,
    clearMachine,
    latestGeneration,
    oldestWaiting,
    readLease,
    releaseLease,
    requestLease,
    setMachine,
    touchLease,
    tryGrant,
    wakeIdleLease,
    type LeaseOwner,
    type LeaseRecord,
} from "../state/sandbox-leases.js";
import type { PersistedSandboxRef } from "../state/schema.js";
import { pauseAtGate, workPause } from "../workflows/pause.js";
import type { ResolveWorkspaceRoot } from "../workspace/paths.js";
import type { ResolveProjectView } from "../workspace/project-view.js";
import type { SandboxClient } from "./client.js";
import { noteExecOutcome, summarizeExec } from "./exec-outcome.js";
import { saltedStepExecId } from "./exec.js";
import { keyedSandboxIdentity } from "./identity.js";
import { LEASE_WORKFLOW_PREFIX, leaseRecordTail, leaseWorkflowIdOf } from "./lease-names.js";
import { readMountsOf } from "./read-mounts.js";
import { leaseRecordsDirOf, registerSandboxReconciler } from "./reconciler.js";
import { SandboxFailure } from "./sandbox-error.js";
import type { ExecEmit, ExecRequest, ExecResult, SandboxRef, ToolchainSource } from "./types.js";

export const LEASE_WORKFLOW = "sandbox-lease";
export const LEASE_QUEUE = "sandbox-leases";
const LEASE_TOPIC = "lease";
const GRANTED_EVENT = "granted";

/** The tick of a lease workflow: each tick reads the owner and tests the lease for idleness. */
const DEFAULT_TICK_SECONDS = 60;

/** One slice of a wait of a consumer. Between two slices the wait reads the cancel state and mirrors a pause. */
const WAIT_SLICE_SECONDS = 10;

/** The poll of a wait for an event. A client outside the engine reads the event table, and no notification wakes it. */
const EVENT_POLL_MS = 500;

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
const HealthSchema = z.object({ runningExecs: z.number().int().nonnegative().optional() });

const TERMINAL_STATUSES = new Set<string>([StatusString.SUCCESS, StatusString.ERROR, StatusString.CANCELLED, StatusString.MAX_RECOVERY_ATTEMPTS_EXCEEDED]);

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
    /** The spawn session of a run step or of a data profile. It goes into the input of the lease workflow. */
    readonly session: SpawnSession;
    /**
     * The host root of the profile tree of the index root of an index root scope, `{root of the index root}/profile`.
     * The lease row records it, because the module and the reconciler remove the exec records of the lease from it with
     * no session. A lease of an analysis scope resolves the root of its analysis, and it gives none.
     */
    readonly indexRootPath?: string;
    /** The work of the consumer. A pause of the lease workflow belongs to it. */
    readonly work: { readonly kind: WorkKind; readonly id: string };
    readonly spawn?: LeaseSpawnSpec;
    /** Writes a part to the stream of the consumer. A wait mirrors the pause of the lease workflow through it. */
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

/** The callbacks of the waits of an exec, and the tool call of the exec. */
export type ExecWaits = Pick<LeaseBinding, "emit" | "onSandboxWait"> & { readonly invocationId?: string };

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
    acquire(binding: LeaseBinding, size: ResourceSpec): Promise<AcquireOutcome>;
    release(leaseKey: string): Promise<void>;
    /**
     * End each lease of the given owner workflows, and do not wait for the lease workflows. A host that cancels
     * work calls it, thus the machines go now and not at the next tick of each lease workflow.
     */
    releaseOwnedBy(ownerWorkflowIds: readonly string[]): Promise<void>;
    exec(leaseKey: string, request: ExecRequest, emit: ExecEmit, waits?: ExecWaits): Promise<Result<ExecResult, NoLease>>;
    bind(binding: LeaseBinding): BoundLease;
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
    readonly runAuthorizer: RunAuthorizer;
    /** Default {@link DEFAULT_IDLE_PERIOD_MS}. */
    readonly idlePeriodMs?: number;
    readonly pauseRetryDelaysMs?: readonly number[];
    readonly logger?: Logger;
    /** The DBOS client of the enqueue, the sends, and the waits of a consumer. */
    readonly dbosClient: () => Promise<DBOSClient>;
    /** The fetch of the health probe. Defaults to `globalThis.fetch`. */
    readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
    /** The tick of a lease workflow, in seconds. Default 60. */
    readonly tickSeconds?: number;
};

type LeaseWorkflowInput = {
    readonly leaseWorkflowId: string;
    readonly leaseKey: string;
    readonly owner: LeaseOwner;
    readonly ownerWorkflowId: string;
    readonly work: { readonly kind: WorkKind; readonly id: string };
    readonly session: SpawnSession;
    readonly spawn: LeaseSpawnSpec;
    readonly size: ResourceSpec;
    /** Unix ms of the request, for the metric of the wait. */
    readonly requestedAtMs: number;
};

type LeaseMessage =
    | { readonly kind: "release"; readonly reason: string }
    | { readonly kind: "machine"; readonly after: number }
    | { readonly kind: "machine-lost"; readonly machine: PersistedSandboxRef; readonly oomKilled: boolean }
    | { readonly kind: "capacity" };

type MachineEvent = { readonly kind: "ready"; readonly ref: PersistedSandboxRef } | { readonly kind: "failed"; readonly detail: string };

type SpawnOutcome =
    | { readonly kind: "ready"; readonly ref: PersistedSandboxRef }
    | { readonly kind: "suspended"; readonly reason: string }
    | { readonly kind: "refused"; readonly reason: string }
    | { readonly kind: "failed"; readonly detail: string };

type TickOutcome = "owner-ended" | "busy" | "idle-removed" | "dead-removed" | "none";

function machineEventKey(generation: number): string {
    return `machine:${generation}`;
}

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

/** The owner fields of a lease record, with no other field. */
function ownerOfLease(lease: LeaseRecord): LeaseOwner {
    return lease.analysisId !== undefined ? { analysisId: lease.analysisId } : { indexRootId: lease.indexRootId, rootPath: lease.rootPath };
}

/**
 * The id of the lease workflow of one generation. A lease of an index root has a prefix of its own, thus the purge of an
 * analysis, which finds the lease workflows of the analysis by the prefix of its id, never finds a lease of an index root
 * whose id is the same text.
 */
function leaseWorkflowIdOfOwner(owner: LeaseOwner, leaseKey: string, generation: number): string {
    return owner.analysisId !== undefined
        ? leaseWorkflowIdOf(owner.analysisId, leaseKey, generation)
        : `${LEASE_WORKFLOW_PREFIX}-index-root:${owner.indexRootId}:${leaseKey}:${generation}`;
}

/** Run `fn` as a step when the caller is a workflow body, and inline when the caller is a step or no workflow. */
function durably<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return DBOS.isInWorkflow() ? DBOS.runStep(fn, { name }) : fn();
}

/** True once the workflow of the caller is canceled. Outside a workflow, nothing can cancel the caller. */
async function callerCanceled(): Promise<boolean> {
    const workflowId = DBOS.workflowID;
    if (workflowId === undefined) return false;
    const status = await DBOS.getWorkflowStatus(workflowId);
    return status?.status === StatusString.CANCELLED;
}

export function createSandboxLeases(config: SandboxLeasesConfig): SandboxLeases {
    const logger = (config.logger ?? createNoopLogger()).named("sandbox-leases");
    const { pool, client } = config;
    const idlePeriodMs = config.idlePeriodMs ?? DEFAULT_IDLE_PERIOD_MS;
    const fetchImpl = config.fetch ?? fetch;
    const engine = config.dbosClient;
    const tickSeconds = config.tickSeconds ?? DEFAULT_TICK_SECONDS;

    let queueRegistered: Promise<unknown> | undefined;
    const registerQueue = (dbos: DBOSClient): Promise<unknown> => {
        queueRegistered ??= dbos.registerQueue(LEASE_QUEUE, { onConflict: "never_update" }).catch((cause: unknown) => {
            queueRegistered = undefined;
            throw cause;
        });
        return queueRegistered;
    };

    registerSandboxReconciler({
        pool,
        sandboxClient: client,
        resolveWorkspaceRoot: config.resolveWorkspaceRoot,
        cancel: async (workflowId) => (await engine()).cancelWorkflow(workflowId),
        logger: config.logger,
    });

    const removeRecords = async (owner: LeaseOwner, leaseKey: string): Promise<void> => {
        await rm(await leaseRecordsDirOf({ ...owner, leaseKey }, config.resolveWorkspaceRoot), { recursive: true, force: true });
    };

    const teardownQuietly = async (ref: SandboxRef, cause: MachineReplacementCause): Promise<void> => {
        try {
            await client.teardown(ref);
        } catch (failure) {
            // The reconciler removes a machine whose lease ended, thus a failed teardown leaks nothing for long.
            logger.warn("the teardown of a machine failed", { sandboxId: ref.sandboxId, ...logger.errorFields(failure) });
        }
        recordMachineReplaced({ cause });
    };

    // ── The lease workflow ────────────────────────────────────────────

    const waiterOfLease = (input: LeaseWorkflowInput): PauseWaiter => {
        const kind = input.work.kind;
        switch (kind) {
            case "profile":
                return { kind: "profile" };
            case "run":
                return { kind: "step", stepId: input.session.runFrame.stepId };
            case "turn":
                throw new Error("A chat turn holds no sandbox lease.");
            case "call":
                throw new Error("A background call holds no sandbox lease, because each sandbox tool is inline.");
            default: {
                const exhaustive: never = kind;
                throw new Error(`Unknown work kind: ${String(exhaustive)}`);
            }
        }
    };

    const runLease = async (input: LeaseWorkflowInput): Promise<void> => {
        const log = logger.with({ leaseWorkflowId: input.leaseWorkflowId, ownerWorkflowId: input.ownerWorkflowId });
        const id = input.leaseWorkflowId;
        const pause = workPause({
            pool,
            workId: input.work.id,
            workKind: input.work.kind,
            waiter: waiterOfLease(input),
            ...pauseOwnerOf(input.owner),
            userId: input.session.identity.user,
            // A host reads the streams of the work, not of the lease workflow. The wait of the consumer mirrors the pause.
            emit: () => Promise.resolve(),
            retryDelaysMs: config.pauseRetryDelaysMs,
            run: { session: input.session, authorizer: config.runAuthorizer },
            logger: log,
        });

        const ownerEnded = (): Promise<boolean> =>
            DBOS.runStep(
                async () => {
                    const status = await DBOS.getWorkflowStatus(input.ownerWorkflowId);
                    return status === null || TERMINAL_STATUSES.has(status.status);
                },
                { name: "lease.owner" },
            );

        const wakeNext = async (): Promise<void> => {
            const next = await DBOS.runStep(async () => unwrapOrThrow(await oldestWaiting(pool)), { name: "lease.next" });
            if (next !== undefined && next !== id) await DBOS.send(next, { kind: "capacity" } satisfies LeaseMessage, LEASE_TOPIC);
        };

        const end = async (reason: string): Promise<void> => {
            await DBOS.runStep(
                async () => {
                    const released = unwrapOrThrow(await releaseLease(pool, id, reason));
                    if (released?.machine !== undefined) await teardownQuietly(released.machine, "release");
                    await removeRecords(input.owner, input.leaseKey);
                },
                { name: "lease.release" },
            );
            log.info("lease released", { reason });
            await wakeNext();
        };

        /** `grantedAtMs`: the time of the grant, given only for the first machine, whose start ends the wait of the request. */
        const spawn = (machineGeneration: number, grantedAtMs?: number): Promise<SpawnOutcome> =>
            DBOS.runStep(
                async (): Promise<SpawnOutcome> => {
                    const identity = keyedSandboxIdentity(input.session.runFrame.runId, `${id}#${machineGeneration}`);
                    const startedAt = Date.now();
                    const ownRoot = input.owner.analysisId !== undefined ? await config.resolveWorkspaceRoot(input.owner.analysisId) : input.owner.rootPath;
                    const readMounts = await readMountsOf(config, input.session, ownRoot);
                    if (readMounts.isErr()) {
                        log.warn("the view of the session could not be resolved for a machine", { failure: readMounts.error.kind });
                        return { kind: "failed", detail: "the view of the project of the session could not be resolved" };
                    }
                    const created = await client.createSandbox(
                        input.session,
                        {
                            ownerWorkflowId: id,
                            recordTail: leaseRecordTail(input.leaseKey),
                            resources: input.size,
                            image: input.spawn.image,
                            extraEnv: input.spawn.extraEnv === undefined ? undefined : { ...input.spawn.extraEnv },
                            readOnly: input.spawn.readOnly,
                            writableTail: input.spawn.writableTail,
                            readMounts: readMounts.value,
                        },
                        identity,
                    );
                    if (created.isErr()) {
                        const failure = created.error;
                        if (failure.type === "labels_refused") {
                            return failure.suspend ? { kind: "suspended", reason: failure.reason } : { kind: "refused", reason: failure.reason };
                        }
                        return { kind: "failed", detail: new SandboxFailure(failure).message };
                    }
                    unwrapOrThrow(await setMachine(pool, id, created.value, machineGeneration));
                    recordMachineStart({ backend: created.value.backend, startMs: Date.now() - startedAt });
                    if (grantedAtMs !== undefined) recordLeaseWait({ backend: created.value.backend, waitMs: grantedAtMs - input.requestedAtMs });
                    return { kind: "ready", ref: created.value };
                },
                { name: "lease.spawn" },
            );

        /**
         * Start a machine. A gate refusal with the suspend flag waits in a pause under the work of the consumer. A lease of
         * a source has no person who can resume a pause, thus the refusal ends its spawn.
         */
        const startMachine = async (machineGeneration: number, grantedAtMs?: number): Promise<SpawnOutcome> => {
            for (;;) {
                const spawned = await spawn(machineGeneration, grantedAtMs);
                if (spawned.kind === "suspended" && input.owner.analysisId !== undefined) {
                    await pauseAtGate(pause, spawned.reason);
                    if (await ownerEnded()) return { kind: "refused", reason: "owner-ended" };
                    continue;
                }
                const outcome: Exclude<SpawnOutcome, { readonly kind: "suspended" }> =
                    spawned.kind === "suspended" ? { kind: "refused", reason: spawned.reason } : spawned;
                const event: MachineEvent =
                    outcome.kind === "ready" ? outcome : { kind: "failed", detail: outcome.kind === "refused" ? outcome.reason : outcome.detail };
                await DBOS.setEvent(machineEventKey(machineGeneration), event);
                return outcome;
            }
        };

        /**
         * Wait for the grant of the row: the first grant, and the grant again after the idle removal. A message that
         * is not a release only makes the loop ask again. `released`: the row ended before the grant. `ended`: a
         * release or the end of the owner, and the lease must end with the reason.
         */
        const awaitGrant = async (): Promise<
            | { readonly kind: "granted"; readonly size: ResourceSpec; readonly atMs: number }
            | { readonly kind: "released" }
            | { readonly kind: "ended"; readonly reason: string }
        > => {
            for (;;) {
                const grant = await DBOS.runStep(
                    async () => ({ outcome: unwrapOrThrow(await tryGrant(pool, id, config.resourcePolicy?.budget)), atMs: Date.now() }),
                    { name: "lease.grant" },
                );
                if (grant.outcome.kind === "granted") {
                    // A free capacity can admit the next request too.
                    await wakeNext();
                    return { kind: "granted", size: grant.outcome.size, atMs: grant.atMs };
                }
                if (grant.outcome.kind === "released") return { kind: "released" };
                const message = await DBOS.recv<LeaseMessage>(LEASE_TOPIC, tickSeconds);
                if (message?.kind === "release") return { kind: "ended", reason: message.reason };
                if (await ownerEnded()) return { kind: "ended", reason: "owner-ended" };
            }
        };

        // 1. The grant.
        const first = await awaitGrant();
        if (first.kind !== "granted") {
            await DBOS.setEvent(GRANTED_EVENT, { kind: "refused", reason: "released" } satisfies AcquireOutcome);
            if (first.kind === "ended") await end(first.reason);
            return;
        }
        const size = first.size;

        // 2. The first machine.
        let machineGeneration = 1;
        const started = await startMachine(machineGeneration, first.atMs);
        if (started.kind !== "ready") {
            const outcome: AcquireOutcome =
                started.kind === "failed"
                    ? { kind: "failed", detail: started.detail }
                    : { kind: "refused", reason: started.kind === "refused" ? started.reason : "suspended" };
            await DBOS.setEvent(GRANTED_EVENT, outcome);
            await end(outcome.kind === "failed" ? "spawn-failed" : `refused:${outcome.reason}`);
            return;
        }
        await DBOS.setEvent(GRANTED_EVENT, { kind: "granted", size } satisfies AcquireOutcome);

        // 3. The life of the lease.
        let reason = "released";
        for (;;) {
            const message = await DBOS.recv<LeaseMessage>(LEASE_TOPIC, tickSeconds);
            if (message === null) {
                const generation = machineGeneration;
                const tick = await DBOS.runStep(() => tickOnce(id, generation, input.ownerWorkflowId), { name: "lease.tick" });
                if (tick === "owner-ended") {
                    reason = "owner-ended";
                    break;
                }
                // The idle removal gave back the grant, thus the capacity can admit the next request.
                if (tick === "idle-removed") await wakeNext();
                continue;
            }
            if (message.kind === "release") {
                reason = message.reason;
                break;
            }
            if (message.kind === "machine") {
                // A request names the generation that its exec found empty. A later generation already answers it.
                if (message.after < machineGeneration) continue;
                // An idle lease that an exec moved to `requested` waits for its grant again. A granted lease gets it at once.
                const grant = await awaitGrant();
                if (grant.kind !== "granted") {
                    await DBOS.setEvent(machineEventKey(machineGeneration + 1), { kind: "failed", detail: "the lease ended" } satisfies MachineEvent);
                    reason = grant.kind === "ended" ? grant.reason : "released";
                    break;
                }
                const next = await startMachine(machineGeneration + 1);
                if (next.kind !== "ready") {
                    reason = next.kind === "failed" ? "spawn-failed" : `refused:${next.kind === "refused" ? next.reason : "suspended"}`;
                    break;
                }
                machineGeneration += 1;
                continue;
            }
            if (message.kind === "machine-lost") {
                // The exec that saw the death cleared the machine from the row. The teardown removes what remains.
                await DBOS.runStep(() => teardownQuietly(message.machine, message.oomKilled ? "oom" : "dead"), { name: "lease.lost" });
            }
        }
        await end(reason);
    };

    const leaseWorkflow = DBOS.registerWorkflow(
        async (input: LeaseWorkflowInput): Promise<void> => {
            const untrack = trackLeaseWorkflow();
            try {
                await runLease(input);
            } finally {
                untrack();
            }
        },
        { name: LEASE_WORKFLOW },
    );

    /** One tick of a lease: the end of the owner, a dead machine, and the idle removal, which moves the lease to `idle`. */
    const tickOnce = async (id: string, machineGeneration: number, ownerWorkflowId: string): Promise<TickOutcome> => {
        const owner = await DBOS.getWorkflowStatus(ownerWorkflowId);
        if (owner === null || TERMINAL_STATUSES.has(owner.status)) return "owner-ended";
        const lease = unwrapOrThrow(await readLease(pool, id));
        if (lease?.state !== "granted" || lease.machineGeneration !== machineGeneration) return "none";
        const machine = lease.machine;
        // A lease whose machine died has no machine to ask, and only the idle period decides.
        if (machine === undefined) return (await idleRemoval(id, machineGeneration)) ? "idle-removed" : "none";
        const running = await runningExecs(machine);
        if (running === "unreachable") {
            const liveness = await client.isAlive(machine).catch(() => undefined);
            if (liveness?.alive !== false) return "none";
            const lost = unwrapOrThrow(await clearMachine(pool, id, machineGeneration));
            if (lost !== undefined) await teardownQuietly(lost, liveness.oomKilled ? "oom" : "dead");
            return "dead-removed";
        }
        // A command that runs keeps its machine, also when no host polls it, for example during a restart.
        if (running > 0) {
            unwrapOrThrow(await touchLease(pool, id));
            return "busy";
        }
        return (await idleRemoval(id, machineGeneration)) ? "idle-removed" : "none";
    };

    /** Move the lease to `idle` when no exec used it for the idle period, and remove its machine. */
    const idleRemoval = async (id: string, machineGeneration: number): Promise<boolean> => {
        const idle = unwrapOrThrow(await clearIdleMachine(pool, id, machineGeneration, idlePeriodMs));
        if (idle === undefined) return false;
        if (idle.machine !== undefined) await teardownQuietly(idle.machine, "idle");
        return true;
    };

    const runningExecs = async (machine: SandboxRef): Promise<number | "unreachable"> => {
        try {
            const response = await fetchImpl(`http://${machine.host}:${machine.port}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
            if (!response.ok) return "unreachable";
            const health = HealthSchema.safeParse(await response.json());
            return health.success ? (health.data.runningExecs ?? 1) : 1;
        } catch {
            return "unreachable";
        }
    };

    // ── The waits of a consumer ───────────────────────────────────────

    /**
     * Wait for an event of a lease workflow. Between two slices, the wait reads the cancel state of its caller and
     * mirrors the pause of the lease workflow into the stream of the consumer. `ended`: the lease workflow ended with
     * no event under the key.
     */
    const waitForEvent = async <T>(lease: LeaseRecord, key: string, mirror: LeaseBinding["emit"]): Promise<T | "ended"> => {
        const dbos = await engine();
        let mirrored: PauseRecord | undefined;
        for (;;) {
            const value = await dbos.getEvent<T>(lease.leaseWorkflowId, key, { timeoutSeconds: WAIT_SLICE_SECONDS, pollingIntervalMs: EVENT_POLL_MS });
            if (value !== null) {
                if (mirrored !== undefined && mirror !== undefined) await mirrorEnd(lease, mirror, mirrored);
                return value;
            }
            if (await callerCanceled()) throw new DBOSErrors.DBOSWorkflowCancelledError(DBOS.workflowID ?? lease.leaseWorkflowId);
            const status = await dbos.getWorkflow(lease.leaseWorkflowId);
            if (status !== undefined && TERMINAL_STATUSES.has(status.status)) {
                const last = await dbos.getEvent<T>(lease.leaseWorkflowId, key, { timeoutSeconds: 0 });
                if (last === null) return "ended";
                if (mirrored !== undefined && mirror !== undefined) await mirrorEnd(lease, mirror, mirrored);
                return last;
            }
            if (mirror !== undefined) mirrored = await mirrorPause(lease, mirror, mirrored);
        }
    };

    /**
     * A lease workflow pauses only at its label gate with the cause `host`, thus its wait is in `paused`, and nothing
     * but a resume ends it.
     */
    const mirrorEnd = (lease: LeaseRecord, mirror: NonNullable<LeaseBinding["emit"]>, last: PauseRecord): Promise<void> =>
        mirror({
            type: "data-pause",
            id: lease.leaseWorkflowId,
            workId: lease.workId,
            workKind: lease.workKind,
            waiter: last.waiter,
            state: "running",
            cause: last.cause,
            pausedAt: last.pausedAt,
            endedAt: new Date().toISOString(),
            end: "resume",
        });

    const mirrorPause = async (
        lease: LeaseRecord,
        mirror: NonNullable<LeaseBinding["emit"]>,
        mirrored: PauseRecord | undefined,
    ): Promise<PauseRecord | undefined> => {
        const pauses = unwrapOrThrow(await queryPausesOfWork(pool, pauseOwnerOf(lease), lease.workId));
        const pause = pauses.find((row) => row.workflowId === lease.leaseWorkflowId);
        if (pause === undefined) {
            if (mirrored !== undefined) await mirrorEnd(lease, mirror, mirrored);
            return undefined;
        }
        if (mirrored?.state === pause.state && mirrored.attempt === pause.attempt && mirrored.pausedAt === pause.pausedAt) return mirrored;
        await mirror({
            type: "data-pause",
            id: lease.leaseWorkflowId,
            workId: lease.workId,
            workKind: lease.workKind,
            waiter: pause.waiter,
            state: pause.state,
            cause: pause.cause,
            pausedAt: pause.pausedAt,
            attempt: pause.attempt,
            retryAt: pause.retryAt,
        });
        return pause;
    };

    const enqueue = async (binding: LeaseBinding, lease: LeaseRecord, size: ResourceSpec): Promise<void> => {
        const dbos = await engine();
        await registerQueue(dbos);
        const input: LeaseWorkflowInput = {
            leaseWorkflowId: lease.leaseWorkflowId,
            leaseKey: lease.leaseKey,
            owner: ownerOfLease(lease),
            ownerWorkflowId: lease.ownerWorkflowId,
            work: binding.work,
            session: binding.session,
            spawn: binding.spawn ?? {},
            size,
            requestedAtMs: Date.now(),
        };
        // DBOS gives back the existing workflow for an id that it holds, thus a rerun starts nothing new.
        await dbos.enqueue(
            { workflowName: leaseWorkflow.name, queueName: LEASE_QUEUE, workflowID: lease.leaseWorkflowId, appVersion: DBOS.applicationVersion },
            input,
        );
    };

    /** Tell the lease workflow to end. A lease workflow in a pause reads no message, thus this ends it here. */
    const stopLease = async (lease: LeaseRecord): Promise<"ended" | "told"> => {
        const dbos = await engine();
        const pauses = unwrapOrThrow(await queryPausesOfWork(pool, pauseOwnerOf(lease), lease.workId));
        if (pauses.some((row) => row.workflowId === lease.leaseWorkflowId)) {
            // A lease workflow that waits in a pause holds no machine, and it reads no message of the lease until a
            // resume. Thus the release ends it here.
            await dbos.cancelWorkflow(lease.leaseWorkflowId);
            unwrapOrThrow(await releaseLease(pool, lease.leaseWorkflowId, "released"));
            await removeRecords(ownerOfLease(lease), lease.leaseKey);
            const next = unwrapOrThrow(await oldestWaiting(pool));
            if (next !== undefined) await dbos.send(next, { kind: "capacity" } satisfies LeaseMessage, LEASE_TOPIC);
            return "ended";
        }
        await dbos.send(lease.leaseWorkflowId, { kind: "release", reason: "released" } satisfies LeaseMessage, LEASE_TOPIC, `${lease.leaseWorkflowId}:release`);
        return "told";
    };

    const release = async (leaseKey: string): Promise<void> => {
        const lease = unwrapOrThrow(await activeLease(pool, leaseKey));
        if (lease === undefined) return;
        if ((await stopLease(lease)) === "ended") return;
        const dbos = await engine();
        for (;;) {
            const handle = await dbos.getWorkflow(lease.leaseWorkflowId);
            if (handle === undefined || TERMINAL_STATUSES.has(handle.status)) return;
            const row = unwrapOrThrow(await readLease(pool, lease.leaseWorkflowId));
            if (row?.state === "released") return;
            if (await callerCanceled()) throw new DBOSErrors.DBOSWorkflowCancelledError(DBOS.workflowID ?? lease.leaseWorkflowId);
            await sleep(1_000);
        }
    };

    const acquire = async (binding: LeaseBinding, requested: ResourceSpec): Promise<AcquireOutcome> => {
        const size = clampResources(requested, client.resourceLimits);
        const ownerWorkflowId = DBOS.workflowID;
        if (ownerWorkflowId === undefined) throw new Error("a sandbox lease is acquired inside a DBOS workflow, and none is active");
        for (;;) {
            let lease = unwrapOrThrow(await activeLease(pool, binding.leaseKey));
            if (lease !== undefined && !sameSize(lease.requested, size)) {
                await release(binding.leaseKey);
                lease = undefined;
            }
            if (lease === undefined) {
                const generation = unwrapOrThrow(await latestGeneration(pool, binding.leaseKey)) + 1;
                const owner = leaseOwnerOf(binding);
                unwrapOrThrow(
                    await requestLease(pool, {
                        ...owner,
                        leaseWorkflowId: leaseWorkflowIdOfOwner(owner, binding.leaseKey, generation),
                        leaseKey: binding.leaseKey,
                        generation,
                        ownerWorkflowId,
                        workKind: binding.work.kind,
                        workId: binding.work.id,
                        requested: size,
                    }),
                );
                lease = unwrapOrThrow(await activeLease(pool, binding.leaseKey));
                // A concurrent request of the same key won the insert. The loop reads its lease again.
                if (lease === undefined || !sameSize(lease.requested, size)) continue;
            }
            await enqueue(binding, lease, size);
            const outcome = await waitForEvent<AcquireOutcome>(lease, GRANTED_EVENT, binding.emit);
            if (outcome !== "ended") return outcome;
            const row = unwrapOrThrow(await readLease(pool, lease.leaseWorkflowId));
            return { kind: "failed", detail: `the lease ended before its grant (${row?.releaseReason ?? "no reason"})` };
        }
    };

    /**
     * Get a machine for an exec that found none: ask the lease workflow, and wait for the next machine generation. The
     * lease workflow asks for the grant first when the lease is `requested` after the idle removal.
     */
    const requestMachine = async (lease: LeaseRecord, after: number, waits: ExecWaits): Promise<Result<SandboxRef, NoLease>> => {
        const dbos = await engine();
        const key = DBOS.workflowID === undefined ? undefined : `${DBOS.workflowID}:${String(DBOS.stepID)}:machine:${after}`;
        await waits.onSandboxWait?.({ state: "waiting", size: lease.requested, invocationId: waits.invocationId });
        await dbos.send(lease.leaseWorkflowId, { kind: "machine", after } satisfies LeaseMessage, LEASE_TOPIC, key);
        const event = await waitForEvent<MachineEvent>(lease, machineEventKey(after + 1), waits.emit);
        if (event === "ended") return err({ kind: "no_lease", detail: "the lease ended" });
        if (event.kind === "failed") return err({ kind: "no_lease", detail: `the sandbox did not start again: ${event.detail}` });
        await waits.onSandboxWait?.({ state: "ready", invocationId: waits.invocationId });
        return ok(event.ref);
    };

    /**
     * The lease of an exec, and its machine when it has one. An idle lease moves to `requested` here, thus the exec
     * waits for the grant and a new machine. A `requested` lease with a machine generation is such a lease, for
     * example after a recovery of the exec. A `requested` lease with no generation has no acquire yet.
     */
    const leaseOfExec = async (
        leaseKey: string,
    ): Promise<{ readonly lease: LeaseRecord; readonly machine?: SandboxRef; readonly machineGeneration: number } | undefined> => {
        const lease = unwrapOrThrow(await activeLease(pool, leaseKey));
        if (lease === undefined) return undefined;
        switch (lease.state) {
            case "granted": {
                // The use is written before the submit, thus the idle removal cannot take the machine of this exec.
                const touched = unwrapOrThrow(await touchLease(pool, lease.leaseWorkflowId));
                // The idle removal won the row between the two reads, thus the lease is idle now.
                if (touched === undefined) return leaseOfExec(leaseKey);
                return { lease, machine: touched.machine, machineGeneration: touched.machineGeneration };
            }
            case "idle":
                unwrapOrThrow(await wakeIdleLease(pool, lease.leaseWorkflowId));
                return { lease, machineGeneration: lease.machineGeneration };
            case "requested":
                return lease.machineGeneration === 0 ? undefined : { lease, machineGeneration: lease.machineGeneration };
            case "released":
                return undefined;
            default: {
                const exhaustive: never = lease.state;
                throw new Error(`unhandled lease state: ${String(exhaustive)}`);
            }
        }
    };

    const exec = (leaseKey: string, request: ExecRequest, emit: ExecEmit, waits: ExecWaits = {}): Promise<Result<ExecResult, NoLease>> =>
        durably("sandbox.exec", async (): Promise<Result<ExecResult, NoLease>> => {
            const found = await leaseOfExec(leaseKey);
            if (found === undefined) return err({ kind: "no_lease" });
            const { lease } = found;
            let machine = found.machine;
            let machineGeneration = found.machineGeneration;
            if (machine === undefined) {
                const started = await requestMachine(lease, machineGeneration, waits);
                if (started.isErr()) return err(started.error);
                machine = started.value;
                machineGeneration += 1;
            }
            const timeoutSeconds = request.timeoutSeconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS;
            const result = await client.exec(
                machine,
                { ...request, timeoutSeconds },
                emit,
                Date.now() + timeoutSeconds * 1000 + POLL_GRACE_MS,
                saltedStepExecId(lease.execSalt),
            );
            noteExecOutcome(leaseKey, summarizeExec(result));
            const failure = result.syntheticFailure;
            if (failure === undefined) return ok(result);
            if (failure.reason === "sandbox-dead" || failure.reason === "sandbox-oom-killed" || failure.reason === "sandbox-no-exec-token") {
                // The row forgets the dead or untokened machine before the exec returns, thus the next exec asks for a
                // new one.
                const lost = unwrapOrThrow(await clearMachine(pool, lease.leaseWorkflowId, machineGeneration));
                logger.warn("the machine of a lease was lost during an exec", {
                    leaseKey,
                    leaseWorkflowId: lease.leaseWorkflowId,
                    sandboxId: machine.sandboxId,
                    machineGeneration,
                    execId: result.execId,
                    cause: failure.reason,
                });
                if (lost !== undefined) {
                    const dbos = await engine();
                    await dbos.send(
                        lease.leaseWorkflowId,
                        { kind: "machine-lost", machine: lost, oomKilled: failure.reason === "sandbox-oom-killed" } satisfies LeaseMessage,
                        LEASE_TOPIC,
                        `${result.execId}:lost`,
                    );
                }
            }
            return ok({ ...result, syntheticFailure: { ...failure, memoryLimitGb: lease.granted?.memoryGb } });
        });

    const leases: SandboxLeases = {
        toolchainSource: client.toolchainSource,
        acquire: (binding, size) =>
            durably("sandbox.acquire", async () => {
                try {
                    return await acquire(binding, size);
                } catch (failure) {
                    if (failure instanceof DBOSErrors.DBOSWorkflowCancelledError) throw failure;
                    logger.error("an acquire failed", { leaseKey: binding.leaseKey, ...logger.errorFields(failure) });
                    return { kind: "failed", detail: errorMessageOf(failure) ?? textOf(failure) } satisfies AcquireOutcome;
                }
            }),
        release: (leaseKey) => durably("sandbox.release", () => release(leaseKey)),
        releaseOwnedBy: async (ownerWorkflowIds) => {
            for (const lease of unwrapOrThrow(await leasesOwnedBy(pool, ownerWorkflowIds))) await stopLease(lease);
        },
        exec,
        bind: (binding) => ({
            acquire: (size) => leases.acquire(binding, size),
            release: () => leases.release(binding.leaseKey),
            exec: (request, emit, invocationId) =>
                exec(binding.leaseKey, request, emit, { emit: binding.emit, onSandboxWait: binding.onSandboxWait, invocationId }),
        }),
    };
    return leases;
}
