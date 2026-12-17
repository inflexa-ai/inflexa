/**
 * K8s-backed `createSandbox` / `teardown` / `isAlive`.
 *
 * Launches a sandbox Job; pod IP + port 8765 are the host/port the host POSTs
 * `/exec` to and polls. The pod initiates nothing: its confinement is a
 * cluster-side NetworkPolicy, not an in-pod firewall.
 * Storage is wired via the shared session PVC: a flat read-only `volumeMount`
 * of the analysis tree at `/{resourceId}` plus a nested read-write mount of the
 * step's artifact dir, with the lib/ref stores mounted read-only at `/mnt/libs`
 * / `/mnt/refs` when their PVCs are set. The farm of the analysis mounts as a
 * read-only `subPath` of the libs PVC, after the store mount. Container paths
 * and lib-store env come from the shared mount plan; the PVC `subPath`s are
 * derived from the host roots of the spec, the same roots the harness pre-creates
 * the step tree under, so both sides address one directory by construction.
 */

import { mkdir } from "node:fs/promises";
import { join, relative as relativePath, sep } from "node:path";
import { setTimeout as timerSleep } from "node:timers/promises";

import {
    BatchV1Api,
    CoreV1Api,
    KubeConfig,
    type V1EnvVar,
    type V1Job,
    type V1JobList,
    type V1ObjectMeta,
    type V1Pod,
    type V1PodList,
    type V1PodSpec,
    type V1Toleration,
    type V1Volume,
    type V1VolumeMount,
} from "@kubernetes/client-node";
import { ResultAsync, err, ok, type Result } from "neverthrow";

import type { RefStoreMount, ResolveRefStores } from "../config/environment-stores.js";
import { type SandboxError, trySandbox } from "./sandbox-error.js";
import { readFarmLock, resolveFarmSource } from "./farm.js";
import { harnessLabels, MANAGED_BY_LABEL, MANAGED_BY_VALUE, mergeLabels, OWNER_WORKFLOW_KEY, SANDBOX_ID_LABEL } from "./labels.js";
import { buildMountPlan, buildSessionSubPaths, mountCoordsOf, refMountContainerPath } from "./mount-plan.js";
import { EXEC_TOKEN_ENV, mintExecToken, withoutHarnessEnv } from "./identity.js";
import { threadLimitEnv } from "./thread-env.js";
import { scopeResource, type SpawnSession } from "../auth/types.js";
import type {
    FarmLocation,
    FarmSource,
    ManagedSandbox,
    SandboxIdentity,
    SandboxLabels,
    SandboxLiveness,
    SandboxRef,
    SandboxSpec,
    ToolchainSource,
} from "./types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";

/** Read the originating HTTP status off any `SandboxError` variant that carries one. */
function statusOf(e: SandboxError): number | undefined {
    return "status" in e ? e.status : undefined;
}

const SESSION_VOLUME_NAME = "session";
const LIBS_VOLUME_NAME = "libs";
const SHADOW_VOLUME_NAME = "shadow";
const REFS_VOLUME_NAME = "refs";

const SANDBOX_SERVER_PORT = 8765;
const POD_READY_TIMEOUT_MS = 5 * 60_000;
const POD_POLL_INTERVAL_MS = 1_000;
/**
 * How long a pod can take to reach Running before the wait is worth a warning.
 * A sandbox pod on a warm agent node starts in seconds; a minute means the
 * scheduler is waiting for something — a node to come up, a quota, a volume —
 * and the run pays that minute before any command executes.
 */
const POD_READY_SLOW_MS = 60_000;

/**
 * Annotation key of the owning DBOS workflow id. An annotation value has neither
 * a length cap nor a charset restriction, so the id round-trips verbatim and can
 * be handed back to `DBOS.getWorkflowStatus`. Deliberately not a label: nothing
 * selects on it, and a DBOS workflow id can be longer than 63 characters and can
 * hold `:`, thus it is not a valid label value.
 */
const OWNER_WORKFLOW_ANNOTATION = OWNER_WORKFLOW_KEY;

/** The owner workflow id recorded on a Job, or null if it records none. */
function readOwnerWorkflowId(metadata: V1ObjectMeta | undefined): string | null {
    return metadata?.annotations?.[OWNER_WORKFLOW_ANNOTATION] ?? null;
}

/** The Job operations of `BatchV1Api` the module reads, read structurally so tests build fakes cast-free. */
export type BatchJobApi = {
    createNamespacedJob(request: { namespace: string; body: V1Job }): Promise<V1Job>;
    readNamespacedJob(request: { namespace: string; name: string }): Promise<V1Job>;
    deleteNamespacedJob(request: { namespace: string; name: string; propagationPolicy?: string }): Promise<unknown>;
    listNamespacedJob(request: { namespace: string; labelSelector?: string }): Promise<V1JobList>;
};

/** The Pod operations of `CoreV1Api` the module reads, read structurally so tests build fakes cast-free. */
export type CorePodApi = {
    listNamespacedPod(request: { namespace: string; labelSelector?: string }): Promise<V1PodList>;
};

export type K8sClientConfig = {
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    image: string;
    namespace: string;
    /** PVC claim backing the shared session PVC the workspace roots live under. */
    sessionPvc?: string;
    /**
     * Absolute mountpoint of `sessionPvc` on THIS process's filesystem. Required whenever
     * `sessionPvc` is set: a pod addresses the PVC by `subPath`, so the harness must be able
     * to express a resolved workspace root as a path relative to the volume's root. Every
     * root the embedder resolves must therefore live under this directory.
     */
    sessionPvcRoot?: string;
    /** PVC claim mounted read-only at `/mnt/libs` when set. */
    libStorePvc?: string;
    /**
     * Absolute mountpoint of `libStorePvc` on THIS process's filesystem, for
     * a host that mounts the same volume (cortex mounts it at `/mnt/libs`).
     * With the root set, the backend proves the `inflexa.lock` of the
     * resolved farm before the mount — the same gate, and the same degrade,
     * as the Docker backend. Without it, the proof duty stays whole on the
     * farm resolver — see {@link ResolveAnalysisFarm}.
     */
    libStorePvcRoot?: string;
    /**
     * Where the farm of an analysis comes from. Required — the harness never
     * invents a farm location. The farm is a `subPath` into `libStorePvc`,
     * thus `FarmLocation.farmPath` is PVC-relative here. Consulted only when
     * `libStorePvc` is set.
     */
    farmSource: FarmSource;
    /** The declared toolchain owner. Absent means `"store"`, the legacy environment. */
    toolchainSource?: ToolchainSource;
    /**
     * The deployment cannot run an analysis without the package store. Under
     * the fact, a farm that fails the `inflexa.lock` gate refuses the create
     * with `farm_unusable` and no Job is made. Absent keeps the degrade: the
     * store mounts drop, a warning is logged, and the Job is still made. The
     * field names the deployment fact rather than the remediation, so how the
     * harness answers it can evolve without changing the embedder surface; a
     * single-valued union (not a boolean) so future store classes extend it
     * without a breaking change.
     */
    packageStore?: "required";
    /** PVC claim mounted read-only at `/mnt/refs` when set (used when `resolveRefStores` is absent). */
    refStorePvc?: string;
    /** Per-session resolver for reference store mounts. Supersedes `refStorePvc` when set. */
    resolveRefStores?: ResolveRefStores;
    /** Node selector pinning sandbox pods to the dedicated agent pool. Omit for default scheduling. */
    nodeSelector?: Record<string, string>;
    /** Tolerations letting sandbox pods land on tainted agent nodes (e.g. `platform.io/agent-only:NoSchedule`). Omit for none. */
    tolerations?: V1Toleration[];
    /** RuntimeClass for runtime isolation (e.g. `gvisor`). Omit for the default runtime. */
    runtimeClassName?: string;
    /** Injected for tests. */
    batchApi?: BatchJobApi;
    coreApi?: CorePodApi;
};

function deleteJobIgnoreMissing(batchApi: BatchJobApi, namespace: string, name: string): ResultAsync<void, SandboxError> {
    return trySandbox(
        async () => {
            await batchApi.deleteNamespacedJob({
                namespace,
                name,
                propagationPolicy: "Foreground",
            });
        },
        (status, cause) => ({
            type: "teardown_failed",
            op: "k8s.teardown",
            sandboxId: name,
            status,
            cause,
        }),
    ).orElse((e) =>
        // A 404 means the Job is already gone — an idempotent success.
        statusOf(e) === 404 ? ok(undefined) : err(e),
    );
}

function buildKubeApi(): { batchApi: BatchJobApi; coreApi: CorePodApi } {
    const kc = new KubeConfig();
    // In-cluster when running on a pod, else from ~/.kube/config.
    try {
        kc.loadFromCluster();
    } catch {
        kc.loadFromDefault();
    }
    return {
        batchApi: kc.makeApiClient(BatchV1Api),
        coreApi: kc.makeApiClient(CoreV1Api),
    };
}

/**
 * Express a host directory of the sandbox (the own tree, a source, another analysis) as a path relative to the root
 * of the session PVC. A directory outside the PVC cannot be addressed by `subPath` at all, so the pod would silently
 * mount a directory the harness never wrote to — fail loudly instead. `createSandbox` runs inside a DBOS workflow
 * body, where a throw is the durable failure signal.
 */
function sessionSubPathOf(config: K8sClientConfig, hostPath: string, what: string): string {
    if (!config.sessionPvcRoot) {
        throw new Error("k8s sandbox: sessionPvc is set but sessionPvcRoot is not — the PVC subPath of a workspace root cannot be derived");
    }
    const posix = relativePath(config.sessionPvcRoot, hostPath).split(sep).join("/");
    if (posix.length === 0 || posix.startsWith("..") || posix.startsWith("/")) {
        throw new Error(`k8s sandbox: ${what} does not live under sessionPvcRoot (${config.sessionPvcRoot})`);
    }
    return posix;
}

/**
 * A farm location on K8s is a `subPath` into the libs PVC. A subPath must be
 * a relative path with no `..` — an absolute or escaping value would mount a
 * directory nothing resolved. `createSandbox` runs inside a DBOS workflow
 * body, where a throw is the durable failure signal.
 */
function pvcSubPath(value: string, what: string): string {
    if (value.length === 0 || value.startsWith("/") || value.split("/").includes("..")) {
        throw new Error(`k8s sandbox: ${what} must be a non-empty PVC-relative path without '..' (got ${JSON.stringify(value)})`);
    }
    return value;
}

function buildJobSpec(
    session: SpawnSession,
    sandboxSpec: SandboxSpec,
    hostLabels: SandboxLabels,
    config: K8sClientConfig,
    identity: SandboxIdentity,
    farm: FarmLocation | undefined,
    libsMounted: boolean,
    refMounts: readonly RefStoreMount[],
    execToken: string,
): V1Job {
    const { sandboxId } = identity;
    // The lock gate of the package-store spec: `farmPath` is PVC-relative,
    // thus this host can prove the lock only through `libStorePvcRoot`. The
    // caller runs that proof and hands the verdict in `libsMounted`. Without
    // the root, the proof duty stays whole on the farm resolver — see
    // {@link ResolveAnalysisFarm}.
    const coords = mountCoordsOf(session, sandboxSpec);
    const plan = buildMountPlan(
        coords,
        {
            libs: libsMounted,
            refs: refMounts.length > 0,
            toolchainSource: config.toolchainSource,
            cache: libsMounted && farm?.cachePath !== undefined,
        },
        sandboxSpec.readMounts,
    );

    const spec = sandboxSpec.resources;
    // Composed as one record, not as a list of `{name, value}`. A duplicate name
    // in the env of a container resolves at the kubelet, thus the later spread
    // must win here, not there. Only this call sets the exec token, thus each
    // key that the harness sets leaves the extra env of the spec.
    const env = Object.entries({
        ...threadLimitEnv(spec),
        ...plan.env,
        ...withoutHarnessEnv(sandboxSpec.extraEnv),
        [EXEC_TOKEN_ENV]: execToken,
    }).map(([name, value]) => ({ name, value }));

    // requests == limits → Guaranteed QoS and a predictable OOM bound; also
    // satisfies the namespace ResourceQuota, which rejects any pod that omits
    // requests.cpu/memory. The CPU limit can throttle a hot step, but a throttle
    // beats an eviction.
    const quantities: Record<string, string> = {
        cpu: String(spec.cpu),
        memory: `${spec.memoryGb}Gi`,
    };
    if (spec.gpu) quantities["nvidia.com/gpu"] = String(spec.gpu.count);
    const resources = { requests: quantities, limits: quantities };

    const volumes: V1Volume[] = [];
    const volumeMounts: V1VolumeMount[] = [];

    if (config.sessionPvc) {
        const subPaths = buildSessionSubPaths(coords, sessionSubPathOf(config, sandboxSpec.readMounts.ownRoot, `the workspace root of ${coords.analysisId}`));
        volumes.push({
            name: SESSION_VOLUME_NAME,
            persistentVolumeClaim: { claimName: config.sessionPvc },
        });
        // Most-specific path wins: the nested RW mount shadows the RO tree at
        // the step subtree. A read-only sandbox omits the RW mount entirely —
        // only the read-only tree is mounted.
        volumeMounts.push({
            name: SESSION_VOLUME_NAME,
            mountPath: plan.readonlyTreePath,
            subPath: subPaths.ro,
            readOnly: true,
        });
        if (plan.writableStepPath && subPaths.rw) {
            volumeMounts.push({
                name: SESSION_VOLUME_NAME,
                mountPath: plan.writableStepPath,
                subPath: subPaths.rw,
                readOnly: false,
            });
        }
        volumeMounts.push({
            name: SESSION_VOLUME_NAME,
            mountPath: plan.recordsPath,
            subPath: subPaths.records,
            readOnly: false,
        });
        for (const indexRoot of plan.indexRootMounts) {
            volumeMounts.push({
                name: SESSION_VOLUME_NAME,
                mountPath: indexRoot.containerPath,
                subPath: sessionSubPathOf(config, indexRoot.hostPath, `the index root ${indexRoot.indexRootId}`),
                readOnly: true,
            });
        }
        for (const sibling of plan.siblingMounts) {
            volumeMounts.push({
                name: SESSION_VOLUME_NAME,
                mountPath: sibling.containerPath,
                subPath: sessionSubPathOf(config, sibling.hostPath, `the analysis ${sibling.analysisId}`),
                readOnly: true,
            });
            // The exec records of another analysis stay hidden under an empty read-only directory.
            if (sibling.privatePath !== undefined) volumeMounts.push({ name: SHADOW_VOLUME_NAME, mountPath: sibling.privatePath, readOnly: true });
        }
        if (plan.siblingMounts.some((sibling) => sibling.privatePath !== undefined)) volumes.push({ name: SHADOW_VOLUME_NAME, emptyDir: { sizeLimit: "1Ki" } });
    }

    if (config.libStorePvc && plan.libsPath) {
        const cacheSubPath = farm?.cachePath !== undefined && plan.cachePath ? pvcSubPath(farm.cachePath, "the farm cache") : undefined;
        volumes.push({
            name: LIBS_VOLUME_NAME,
            // Volume-level readOnly only when nothing writes through the claim:
            // the cache mount needs write access, and the per-mount flags keep
            // the store and the farm read-only either way.
            persistentVolumeClaim: { claimName: config.libStorePvc, readOnly: cacheSubPath === undefined ? true : undefined },
        });
        volumeMounts.push({
            name: LIBS_VOLUME_NAME,
            mountPath: plan.libsPath,
            readOnly: true,
        });
        // The farm mount comes after the store mount, thus the nesting is stable.
        if (farm && plan.farmPath) {
            volumeMounts.push({
                name: LIBS_VOLUME_NAME,
                mountPath: plan.farmPath,
                subPath: pvcSubPath(farm.farmPath, "the farm"),
                readOnly: true,
            });
        }
        if (cacheSubPath !== undefined && plan.cachePath) {
            volumeMounts.push({
                name: LIBS_VOLUME_NAME,
                mountPath: plan.cachePath,
                subPath: cacheSubPath,
                readOnly: false,
            });
        }
    }

    let refVolumeCount = 0;
    for (const mount of refMounts) {
        if (mount.pvc === undefined || mount.pvc === "") continue;
        const existingVolume = volumes.find((v) => v.persistentVolumeClaim?.claimName === mount.pvc);
        let volumeName: string;
        if (existingVolume !== undefined) {
            volumeName = existingVolume.name;
        } else {
            volumeName = refVolumeCount === 0 ? REFS_VOLUME_NAME : `${REFS_VOLUME_NAME}-${refVolumeCount}`;
            refVolumeCount += 1;
            volumes.push({
                name: volumeName,
                persistentVolumeClaim: { claimName: mount.pvc, readOnly: true },
            });
        }
        const volumeMount: V1VolumeMount = {
            name: volumeName,
            mountPath: refMountContainerPath(mount.mountName),
            readOnly: true,
        };
        if (mount.subPath !== undefined && mount.subPath !== "") {
            volumeMount.subPath = pvcSubPath(mount.subPath, `ref store ${mount.mountName || "root"}`);
        }
        volumeMounts.push(volumeMount);
    }

    const podSpec: V1PodSpec = {
        automountServiceAccountToken: false,
        restartPolicy: "Never",
        containers: [
            {
                name: "sandbox",
                image: sandboxSpec.image ?? config.image,
                imagePullPolicy: "IfNotPresent",
                env,
                resources,
                workingDir: plan.workingDir,
                volumeMounts,
                ports: [{ containerPort: SANDBOX_SERVER_PORT }],
                securityContext: {
                    allowPrivilegeEscalation: false,
                    readOnlyRootFilesystem: false,
                    capabilities: { drop: ["ALL"] },
                },
            },
        ],
        volumes,
        securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
            seccompProfile: { type: "RuntimeDefault" },
        },
    };

    // Pin sandbox pods to the dedicated agent pool and isolate them under the
    // configured RuntimeClass (gVisor). Each field is omitted when unset so the
    // default-scheduling / default-runtime behaviour is preserved.
    if (config.nodeSelector) podSpec.nodeSelector = config.nodeSelector;
    if (config.tolerations) podSpec.tolerations = config.tolerations;
    if (config.runtimeClassName) podSpec.runtimeClassName = config.runtimeClassName;

    // Pod-template placement is load-bearing: a cost reconciler allocates by pod
    // labels, thus a Job-only label is invisible to it.
    const labels = mergeLabels(hostLabels, harnessLabels(session, sandboxId));

    return {
        apiVersion: "batch/v1",
        kind: "Job",
        metadata: {
            name: sandboxId,
            namespace: config.namespace,
            annotations: {
                [OWNER_WORKFLOW_ANNOTATION]: sandboxSpec.ownerWorkflowId,
            },
            labels,
        },
        spec: {
            backoffLimit: 0,
            ttlSecondsAfterFinished: 60,
            template: {
                metadata: {
                    labels,
                },
                spec: podSpec,
            },
        },
    };
}

type PodStatusSnapshot = {
    phase?: string;
    podIP?: string;
    podName?: string;
    /** Why the pod is not there yet — `Unschedulable`, `ContainersNotReady`, and the rest. */
    reason?: string;
};

/**
 * The reason of the first condition the pod does not meet. `PodScheduled` and
 * `Ready` both carry one, and it names what the wait is actually on.
 */
function pendingConditionReason(pod: V1Pod | undefined): string | undefined {
    const unmet = pod?.status?.conditions?.find((condition) => condition.status !== "True" && (condition.reason ?? "") !== "");
    return unmet?.reason;
}

/** Clock and sleep seams, so a test can drive the slow-pod warning without waiting a minute. */
export type WaitForPodReadyDeps = {
    readonly logger?: Logger;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
};

export function waitForPodReady(
    coreApi: CorePodApi,
    namespace: string,
    sandboxId: string,
    deps: WaitForPodReadyDeps = {},
): ResultAsync<{ podIP: string; podName: string }, SandboxError> {
    const createFailed = (status: number | undefined, cause: unknown): SandboxError => ({
        type: "container_create_failed",
        op: "k8s.waitForPodReady",
        sandboxId,
        status,
        cause,
    });
    const now = deps.now ?? (() => Date.now());
    const sleep = deps.sleep ?? timerSleep;
    const logger = (deps.logger ?? createNoopLogger()).named("k8s-client");
    return new ResultAsync(
        (async () => {
            const startedAt = now();
            const deadline = startedAt + POD_READY_TIMEOUT_MS;
            let warnedSlow = false;
            let lastSnapshot: PodStatusSnapshot = {};
            while (now() < deadline) {
                const listed = await trySandbox(
                    () =>
                        coreApi.listNamespacedPod({
                            namespace,
                            labelSelector: `${SANDBOX_ID_LABEL}=${sandboxId}`,
                        }),
                    createFailed,
                );
                if (listed.isErr()) return err(listed.error);
                const pod = listed.value.items[0];
                lastSnapshot = {
                    phase: pod?.status?.phase,
                    podIP: pod?.status?.podIP,
                    podName: pod?.metadata?.name,
                    reason: pendingConditionReason(pod),
                };
                if (pod && pod.status?.phase === "Running" && typeof pod.status.podIP === "string" && pod.metadata?.name) {
                    return ok({ podIP: pod.status.podIP, podName: pod.metadata.name });
                }
                if (pod?.status?.phase === "Failed") {
                    return err(createFailed(undefined, new Error(`K8sSandbox ${sandboxId}: pod phase=Failed before becoming ready`)));
                }
                // One warning for one wait: the pod is still pending a minute in, and
                // the condition reason says what it waits on. The timeout error
                // below reports the five-minute give-up.
                const waitedMs = now() - startedAt;
                if (!warnedSlow && waitedMs >= POD_READY_SLOW_MS) {
                    warnedSlow = true;
                    logger.warn("sandbox pod is slow to reach Running", {
                        sandboxId,
                        namespace,
                        waitedMs,
                        phase: lastSnapshot.phase ?? null,
                        conditionReason: lastSnapshot.reason ?? null,
                    });
                }
                await sleep(POD_POLL_INTERVAL_MS);
            }
            return err(
                createFailed(
                    undefined,
                    new Error(
                        `K8sSandbox ${sandboxId}: pod did not reach Running within ` + `${POD_READY_TIMEOUT_MS}ms (last: ${JSON.stringify(lastSnapshot)})`,
                    ),
                ),
            );
        })(),
    );
}

/** The single pod behind a sandbox Job is in a terminal phase — a genuinely
 *  dead prior attempt, not a machine we should adopt. */
function existingPodIsTerminal(coreApi: CorePodApi, namespace: string, sandboxId: string): ResultAsync<boolean, SandboxError> {
    return trySandbox(
        () =>
            coreApi.listNamespacedPod({
                namespace,
                labelSelector: `${SANDBOX_ID_LABEL}=${sandboxId}`,
            }),
        (status, cause) => ({
            type: "container_create_failed",
            op: "k8s.existingPodIsTerminal",
            sandboxId,
            status,
            cause,
        }),
    ).map((pods) => {
        const phase = pods.items[0]?.status?.phase;
        return phase === "Failed" || phase === "Succeeded";
    });
}

/** Poll until a deleted Job's name is free again — K8s deletion is async, and
 *  recreating under the same name before the old object is gone 409s. */
function waitForJobGone(batchApi: BatchJobApi, namespace: string, name: string): ResultAsync<void, SandboxError> {
    const createFailed = (status: number | undefined, cause: unknown): SandboxError => ({
        type: "container_create_failed",
        op: "k8s.waitForJobGone",
        sandboxId: name,
        status,
        cause,
    });
    return new ResultAsync(
        (async () => {
            const deadline = Date.now() + 60_000;
            while (Date.now() < deadline) {
                const read = await trySandbox(() => batchApi.readNamespacedJob({ namespace, name }), createFailed);
                // A 404 means the prior Job is finally gone — the name is free.
                if (read.isErr()) {
                    if (statusOf(read.error) === 404) return ok(undefined);
                    return err(read.error);
                }
                await timerSleep(500);
            }
            return err(createFailed(undefined, new Error(`K8sSandbox ${name}: prior Job did not delete within 60s`)));
        })(),
    );
}

/**
 * Create the Job, or adopt an existing one on `409 AlreadyExists` — the
 * recovery re-run of the spawn step (see the harness-sandbox-exec spec). A live/starting pod is adopted
 * as-is (the caller's `waitForPodReady` picks up its IP). A terminal pod is a
 * dead prior attempt under the same checkpointed name: delete it, wait for the
 * name to free, and recreate fresh.
 *
 * Adoption (and deletion) is **owner-guarded**: the existing Job's recorded
 * owner workflow id must match this step's `ownerWorkflowId`.
 * Only a recovery re-run carries the same checkpointed identity, so a mismatch
 * means an (astronomically rare) name collision with a *different* step —
 * adopting its pod would send the execs of this step to a sibling, and deleting
 * its Job would kill a live sibling. Refuse loudly instead.
 */
function createOrAdoptJob(
    batchApi: BatchJobApi,
    coreApi: CorePodApi,
    namespace: string,
    sandboxId: string,
    ownerWorkflowId: string,
    job: V1Job,
): ResultAsync<{ readonly adoptedEnv?: readonly V1EnvVar[] }, SandboxError> {
    const createFailed = (status: number | undefined, cause: unknown): SandboxError => ({
        type: "container_create_failed",
        op: "k8s.createNamespacedJob",
        sandboxId,
        status,
        cause,
    });
    return new ResultAsync(
        (async (): Promise<Result<{ readonly adoptedEnv?: readonly V1EnvVar[] }, SandboxError>> => {
            const created = await trySandbox(() => batchApi.createNamespacedJob({ namespace, body: job }), createFailed);
            if (created.isOk()) return ok({});
            if (statusOf(created.error) !== 409) return err(created.error);

            const existingRead = await trySandbox(() => batchApi.readNamespacedJob({ namespace, name: sandboxId }), createFailed);
            if (existingRead.isErr()) return err(existingRead.error);
            const owner = readOwnerWorkflowId(existingRead.value.metadata);
            if (owner !== ownerWorkflowId) {
                return err({
                    type: "name_conflict",
                    op: "k8s.createSandbox",
                    sandboxId,
                    owner,
                });
            }

            const terminal = await existingPodIsTerminal(coreApi, namespace, sandboxId);
            if (terminal.isErr()) return err(terminal.error);
            if (terminal.value) {
                const deleted = await deleteJobIgnoreMissing(batchApi, namespace, sandboxId);
                if (deleted.isErr()) return err(deleted.error);
                const gone = await waitForJobGone(batchApi, namespace, sandboxId);
                if (gone.isErr()) return err(gone.error);
                const recreated = await trySandbox(() => batchApi.createNamespacedJob({ namespace, body: job }), createFailed);
                if (recreated.isErr()) return err(recreated.error);
                return ok({});
            }
            return ok({ adoptedEnv: existingRead.value.spec?.template.spec?.containers[0]?.env ?? [] });
        })(),
    );
}

export function createK8sSandboxOps(config: K8sClientConfig): {
    createSandbox(session: SpawnSession, spec: SandboxSpec, identity: SandboxIdentity, hostLabels: SandboxLabels): ResultAsync<SandboxRef, SandboxError>;
    teardown(ref: SandboxRef): ResultAsync<void, SandboxError>;
    teardownById(sandboxId: string): ResultAsync<void, SandboxError>;
    isAlive(ref: SandboxRef): ResultAsync<SandboxLiveness, SandboxError>;
    isAliveById(sandboxId: string): ResultAsync<SandboxLiveness, SandboxError>;
    listManagedSandboxes(): ResultAsync<ManagedSandbox[], SandboxError>;
} {
    const { batchApi, coreApi } = config.batchApi && config.coreApi ? { batchApi: config.batchApi, coreApi: config.coreApi } : buildKubeApi();

    return {
        createSandbox(session, spec, identity, hostLabels) {
            return new ResultAsync(
                (async () => {
                    const { sandboxId } = identity;
                    const resource = scopeResource(session.scope);
                    const analysisId = resource.resourceId;

                    // Farm resolution comes before any cluster work: a resolver
                    // refusal and a resolver throw refuse the whole call, and no
                    // Job is made.
                    let farm: FarmLocation | undefined;
                    if (config.libStorePvc) {
                        const resolved = await resolveFarmSource(config.farmSource, resource, "k8s.createSandbox");
                        if (resolved.isErr()) return err(resolved.error);
                        farm = resolved.value;
                    }

                    // The `inflexa.lock` gate, for a host that mounts the libs
                    // volume itself. The resolver owes the proof either way,
                    // but a farm half-written between the resolution and this
                    // create still mounts without a second look. The failure
                    // has the two outcomes of the Docker backend. Under the
                    // declared fact the call refuses with `farm_unusable`
                    // before any cluster work, and it logs nothing: the
                    // returned value carries the reason, and the consumer logs
                    // the throw, thus a warning here would record the one fault
                    // twice. Without the fact it degrades — no store mount, the
                    // Job is still made, and the sandbox reports the store as
                    // unavailable.
                    let libsMounted = !!config.libStorePvc;
                    if (config.libStorePvc && config.libStorePvcRoot && farm) {
                        const lock = readFarmLock(join(config.libStorePvcRoot, farm.farmPath));
                        libsMounted = lock.isOk();
                        if (lock.isErr() && config.packageStore === "required") {
                            return err({
                                type: "farm_unusable",
                                op: "k8s.createSandbox",
                                analysisId,
                                farmPath: farm.farmPath,
                                lockPath: lock.error.lockPath,
                                lockError: lock.error.type,
                                cause: lock.error.cause,
                            });
                        }
                        if (lock.isErr()) {
                            (config.logger ?? createNoopLogger())
                                .named("k8s-client")
                                .warn(
                                    "the farm of the analysis has no usable inflexa.lock at sandbox creation — mounting no package store (sandbox degrades to available:false)",
                                    { libStorePvc: config.libStorePvc, farmPath: farm.farmPath, lockError: lock.error.type, sandboxId },
                                );
                        }
                    }

                    let refMounts: RefStoreMount[] = [];
                    const resolveRefStores = config.resolveRefStores;
                    if (resolveRefStores !== undefined) {
                        const resolvedRefs = await trySandbox(
                            () => resolveRefStores(session),
                            (status, cause) => ({
                                type: "container_create_failed",
                                op: "k8s.resolveRefStores",
                                sandboxId,
                                status,
                                cause,
                            }),
                        );
                        if (resolvedRefs.isErr()) return err(resolvedRefs.error);
                        const { writable, readOnly } = resolvedRefs.value;
                        if (writable !== undefined) {
                            const precreatedWritable = await trySandbox(
                                () => mkdir(writable.hostPath, { recursive: true }),
                                (status, cause) => ({
                                    type: "container_create_failed",
                                    op: "k8s.precreateWritableRefStore",
                                    sandboxId,
                                    status,
                                    cause,
                                }),
                            );
                            if (precreatedWritable.isErr()) return err(precreatedWritable.error);
                        }
                        refMounts = [...(writable !== undefined ? [writable] : []), ...readOnly].filter((mount) => mount.pvc !== undefined && mount.pvc !== "");
                    } else if (config.refStorePvc) {
                        refMounts = [{ mountName: "", hostPath: "", pvc: config.refStorePvc }];
                    }

                    const mintedToken = mintExecToken();
                    const job = buildJobSpec(session, spec, hostLabels, config, identity, farm, libsMounted, refMounts, mintedToken);

                    const adopted = await createOrAdoptJob(batchApi, coreApi, config.namespace, sandboxId, spec.ownerWorkflowId, job);
                    if (adopted.isErr()) return err(adopted.error);

                    // A Job whose pod never schedules (quota rejection, no nodes, spot
                    // reclaim) is reaped by neither backoffLimit (an admission rejection
                    // creates no pod to count) nor ttlSecondsAfterFinished (the Job never
                    // finishes) — the Job controller retries pod creation forever. Delete
                    // the Job on any startup failure so a failed create can't leak a
                    // zombie that floods k8s events indefinitely.
                    const ready = await waitForPodReady(coreApi, config.namespace, sandboxId, { logger: config.logger });
                    if (ready.isOk()) {
                        // An adopted Job runs with the token of the attempt that made it. A Job from
                        // before the token gives none, and the exec then refuses the machine.
                        const { adoptedEnv } = adopted.value;
                        const ref: SandboxRef = {
                            sandboxId,
                            host: ready.value.podIP,
                            port: SANDBOX_SERVER_PORT,
                            backend: "k8s",
                            execToken: adoptedEnv === undefined ? mintedToken : adoptedEnv.find((e) => e.name === EXEC_TOKEN_ENV)?.value,
                        };
                        return ok(ref);
                    }
                    await cleanupFailedJob(batchApi, config.namespace, sandboxId, config.logger ?? createNoopLogger());
                    return err(ready.error);
                })(),
            );
        },

        teardown(ref) {
            return deleteJobIgnoreMissing(batchApi, config.namespace, ref.sandboxId);
        },

        teardownById(sandboxId) {
            return deleteJobIgnoreMissing(batchApi, config.namespace, sandboxId);
        },

        listManagedSandboxes() {
            return trySandbox(
                () =>
                    batchApi.listNamespacedJob({
                        namespace: config.namespace,
                        labelSelector: `${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}`,
                    }),
                (status, cause) => ({
                    type: "liveness_failed",
                    op: "k8s.listManagedSandboxes",
                    status,
                    cause,
                }),
            ).map((jobs) =>
                jobs.items
                    .map((j) => {
                        const labels = j.metadata?.labels ?? {};
                        const ts = j.metadata?.creationTimestamp;
                        return {
                            sandboxId: labels[SANDBOX_ID_LABEL] ?? j.metadata?.name ?? "",
                            ownerWorkflowId: readOwnerWorkflowId(j.metadata),
                            createdAtMs: ts ? new Date(ts).getTime() : null,
                        };
                    })
                    .filter((s) => s.sandboxId.length > 0),
            );
        },

        isAlive(ref) {
            return isAliveById(ref.sandboxId);
        },

        isAliveById,
    };

    function isAliveById(sandboxId: string): ResultAsync<SandboxLiveness, SandboxError> {
        return trySandbox(
            () =>
                coreApi.listNamespacedPod({
                    namespace: config.namespace,
                    labelSelector: `${SANDBOX_ID_LABEL}=${sandboxId}`,
                }),
            (status, cause) => ({
                type: "liveness_failed",
                op: "k8s.isAlive",
                sandboxId,
                status,
                cause,
            }),
        )
            .map((pods) => {
                const pod = pods.items[0];
                if (!pod) return { alive: false, oomKilled: false };
                const phase = pod.status?.phase;
                // `Pending` and `Running` are alive; `Succeeded`, `Failed`,
                // `Unknown` are dead. `Pending` covers startup.
                const alive = phase === "Pending" || phase === "Running";
                const oomKilled =
                    !alive &&
                    (pod.status?.containerStatuses ?? []).some(
                        (cs) => cs.state?.terminated?.reason === "OOMKilled" || cs.lastState?.terminated?.reason === "OOMKilled",
                    );
                return { alive, oomKilled };
            })
            .orElse((e) =>
                // A 404 means the pod is gone — observably dead.
                statusOf(e) === 404 ? ok({ alive: false, oomKilled: false }) : err(e),
            );
    }
}

/**
 * Best-effort Job removal after a failed create. The original failure is what
 * matters; a delete error here is logged and swallowed so it never masks the
 * create error returned to the caller.
 */
async function cleanupFailedJob(batchApi: BatchJobApi, namespace: string, sandboxId: string, logger: Logger): Promise<void> {
    const deleted = await deleteJobIgnoreMissing(batchApi, namespace, sandboxId);
    if (deleted.isErr()) {
        logger.named("k8s-client").error("failed to delete Job after startup failure", { sandboxId, err: deleted.error });
    }
}
