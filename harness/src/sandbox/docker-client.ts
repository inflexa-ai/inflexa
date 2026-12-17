/**
 * Docker-backed `createSandbox` / `teardown` / `isAlive`.
 *
 * Thin wrapper around `dockerode`. Storage is wired via `HostConfig.Binds`:
 * a flat read-only mount of the analysis tree at `/{resourceId}`, a nested
 * read-write mount of the step's artifact dir, the package store at
 * `/mnt/libs` with the resolved farm nested inside it, and the ref store at
 * `/mnt/refs` when its host path is configured. Container paths and
 * lib-store env come from the shared mount plan (`mount-plan.ts`).
 *
 * ## The cpu files
 *
 * Two more binds put a small file over `/sys/devices/system/cpu/online` and
 * over `/proc/cpuinfo` (`cpu-files.ts`). Each file describes `spec.cpu` cpus,
 * not the host. The host side of each bind is a file under
 * `<parent of the workspace root>/.cpu/<sandboxId>/`, thus outside the tree
 * that the sandbox sees. `teardown` removes the directory when this process
 * wrote it. A directory from an earlier process stays.
 *
 * ## Confinement
 *
 * The container joins the default bridge and publishes sandbox-server's port to
 * `127.0.0.1` only, so the host can reach `/exec` but the LAN cannot. The
 * sandbox initiates nothing, so it gets no egress. The container is created as
 * root with `CAP_NET_ADMIN` and the `SANDBOX_EGRESS_FIREWALL` flag; the image's
 * root entrypoint installs `iptables -P OUTPUT DROP` (allowing loopback and
 * established return traffic) and then `setpriv`-drops to the workload user,
 * which can neither reach the network nor flush the rules. The executor fact
 * selects that user (`workload-identity.ts`). The host
 * polls `GET /exec/{execId}?since={cursor}` over the published port; the reply
 * rides the established connection, so polling works with egress hard-blocked.
 *
 * The workload ends with `no-new-privileges` and no effective capabilities.
 */

import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { lstatSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Docker from "dockerode";
import { ResultAsync, err, ok, type Result } from "neverthrow";

import { scopeResource, type SpawnSession } from "../auth/types.js";
import type { ResolveRefStores } from "../config/environment-stores.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { tailWritePrefix } from "../workspace/paths.js";
import { type SandboxError, trySandbox } from "./sandbox-error.js";
import { readFarmLock, resolveFarmSource } from "./farm.js";
import { EXEC_TOKEN_ENV, mintExecToken, withoutHarnessEnv } from "./identity.js";
import { harnessLabels, MANAGED_BY_LABEL, MANAGED_BY_VALUE, mergeLabels, OWNER_WORKFLOW_KEY, SANDBOX_ID_LABEL } from "./labels.js";
import { buildMountPlan, mountCoordsOf, refMountContainerPath, REFS_CONTAINER_PATH, sandboxWriteTail } from "./mount-plan.js";
import { CPU_ONLINE_PATH, CPUINFO_PATH, cpuFiles, readHostCpuinfoOnce } from "./cpu-files.js";
import { threadLimitEnv } from "./thread-env.js";
import { workloadIdentityOf, type SandboxExecutor } from "./workload-identity.js";

/** Read the originating HTTP status off any `SandboxError` variant that carries one. */
function statusOf(e: SandboxError): number | undefined {
    return "status" in e ? e.status : undefined;
}
import type { FarmSource, ManagedSandbox, SandboxIdentity, SandboxLabels, SandboxLiveness, SandboxRef, SandboxSpec, ToolchainSource } from "./types.js";

const SANDBOX_SERVER_PORT = 8765;
const HEALTH_TIMEOUT_MS = 30_000;

/** Only this process dials the published port; binding it on every host interface would expose `/exec` to the LAN. */
const SANDBOX_PORT_HOST_IP = "127.0.0.1";

/**
 * The container starts as root so the entrypoint can install the egress
 * firewall; the entrypoint then `setpriv`-drops to the workload user, so the workload
 * still runs unprivileged. sandbox-server refuses to start as root when the
 * firewall flag is set, so an image whose entrypoint skips the drop fails at
 * create time rather than running privileged and unconfined.
 */
const SANDBOX_ROOT_USER = "0:0";
const HEALTH_POLL_MS = 250;

const OWNER_WORKFLOW_LABEL = OWNER_WORKFLOW_KEY;

/**
 * The process limit of a sandbox (`pids.max` of its cgroup). Linux counts each thread
 * as a process here. The thread env gives each pool one thread and each worker pool
 * one worker per cpu, thus a parallel R or Python job holds some hundred tasks at the
 * largest cpu request. 4096 leaves headroom for a library that starts its own thread
 * pool per worker, and a fork bomb then stops at the cgroup, not at the host limit.
 */
const SANDBOX_PIDS_LIMIT = 4096;

/** The exec token in the env of a standing container, or `undefined` when it has none. */
function tokenOfEnv(env: readonly string[] | undefined): string | undefined {
    const prefix = `${EXEC_TOKEN_ENV}=`;
    // The last entry wins in a container env, the same as in the Env array of the create.
    const entries = (env ?? []).filter((kv) => kv.startsWith(prefix));
    const entry = entries[entries.length - 1];
    return entry === undefined ? undefined : entry.slice(prefix.length);
}

/** The directory next to the workspace root that holds the cpu files of each sandbox. */
const CPU_FILES_DIR = ".cpu";

/**
 * The surface of a Docker engine that this module reads. The classes of
 * `dockerode` carry private members, so an injected engine — a test double or a
 * wrapper — names this shape instead. A real `Docker` instance satisfies it.
 */
type EngineContainer = {
    start(): Promise<unknown>;
    stop(options?: { t?: number }): Promise<unknown>;
    remove(options?: { force?: boolean; v?: boolean }): Promise<unknown>;
    inspect(): Promise<EngineInspectInfo>;
};

type EngineInspectInfo = {
    Config?: { Labels?: Record<string, string>; Env?: string[] };
    State: { Running?: boolean; OOMKilled?: boolean };
    NetworkSettings: { Ports?: Record<string, Array<{ HostPort?: string }>> };
};

/**
 * `HostConfig.Annotations` is in the Engine API since 1.43, but not in the types of
 * dockerode. Docker and Podman read the field from the same JSON body, thus the
 * extension only names a field that the API already has.
 */
type ContainerCreateOptions = Docker.ContainerCreateOptions & {
    HostConfig?: Docker.HostConfig & { Annotations?: Record<string, string> };
};

type EngineContainerInfo = {
    Labels?: Record<string, string>;
    Created?: unknown;
};

export type DockerEngine = {
    createContainer(options: ContainerCreateOptions): Promise<EngineContainer>;
    getContainer(id: string): EngineContainer;
    listContainers(options?: { all?: boolean; filters?: { label?: string[] } }): Promise<EngineContainerInfo[]>;
};

export type DockerClientConfig = {
    image: string;
    /** Host lib store; bind-mounted read-only at `/mnt/libs` when set. */
    libStorePath?: string;
    /**
     * Where the farm of an analysis comes from. Required — the harness never
     * invents a farm location. `FarmLocation.farmPath` is a host directory
     * here, bind-mounted read-only at the farm container path. Consulted only
     * when `libStorePath` is set.
     */
    farmSource: FarmSource;
    /** The declared toolchain owner. Absent means `"store"`, the legacy environment. */
    toolchainSource?: ToolchainSource;
    /**
     * The deployment cannot run an analysis without the package store. Under
     * the fact, a farm that fails the `inflexa.lock` gate refuses the create
     * with `farm_unusable` and no container is made. Absent keeps the
     * degrade: the store mounts drop, a warning is logged, and the container
     * is still made. The field names the deployment fact rather than the
     * remediation, so how the harness answers it can evolve without changing
     * the embedder surface; a single-valued union (not a boolean) so future
     * store classes extend it without a breaking change.
     */
    packageStore?: "required";
    /**
     * Host ref store; bind-mounted read-only at `/mnt/refs`. Embedders pass the
     * configured store location unconditionally — existence is (re-)checked at each
     * sandbox creation, so a store installed mid-session is mounted into subsequent
     * sandboxes without a runtime restart.
     */
    refStorePath?: string;
    /** Per-session resolver for reference store mounts. Supersedes `refStorePath` when set. */
    resolveRefStores?: ResolveRefStores;
    /**
     * Force the container platform (e.g. `linux/amd64`). Set by hosts that mount
     * a lib store so the container's arch always matches the store's native
     * binaries; a local image built for a different arch then fails loudly at
     * create rather than crashing inside the sandbox.
     */
    platform?: string;
    /**
     * Unix socket of the Docker-API engine to dial — a Docker daemon socket or a
     * podman Docker-compat socket (both serve the identical REST API). Unset
     * preserves dockerode's default resolution (`DOCKER_HOST`, then the default
     * Docker socket).
     */
    engineSocketPath?: string;
    /** The silence after which a call to the engine fails. Default {@link ENGINE_CALL_TIMEOUT_MS}. */
    engineCallTimeoutMs?: number;
    /** How the engine maps the ids of a container onto the host files. Absent is a VM engine whose file sharing masks the owner. */
    executor?: SandboxExecutor;
    /** Injected for tests. */
    docker?: DockerEngine;
    /** Injected for tests so `/health` polling can be stubbed. */
    fetch?: typeof fetch;
    /**
     * Injected for tests so the `/proc/cpuinfo` of the host can be stubbed. The
     * default reads the file once per process. `undefined` means that the host
     * has no such file, for example macOS.
     */
    readHostCpuinfo?: () => Promise<string | undefined>;
    /**
     * Optional logger so a store degradation (a resolved farm whose `inflexa.lock`
     * is absent or invalid by sandbox-create time) is observable instead of a
     * silent libs-mount drop.
     */
    logger?: Logger;
};

/**
 * Whether `refStorePath` is, right now, a real directory fit to be a bind authority.
 * Deliberately shallow — it checks existence-as-a-directory only, never the store's
 * interior: the harness knows nothing of the ref store's layout, and dataset
 * completeness/receipts are the embedder's concern, so (unlike `libStoreUsable`, which
 * validates harness-known `current` layout) there is nothing here to validate beyond
 * "a directory is present."
 *
 * `lstatSync` (not `statSync`) does NOT follow symlinks, so a symlinked path is rejected
 * even when it resolves to a directory: the bind authority must itself be the store
 * directory, not an indirection that may later point elsewhere.
 *
 * Binding a missing source makes Docker auto-create a root-owned directory at the path —
 * the same hazard `libStoreUsable` documents — which would also brick the embedder's
 * later store install (its store tool cannot write into a root-owned dir).
 */
function refStoreUsable(refStorePath: string): boolean {
    try {
        return lstatSync(refStorePath).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Write the cpu files of one sandbox into `dir` and return their binds.
 *
 * The directory `.cpu` is made with no `recursive` option on purpose. The
 * parent of the workspace root must exist already. Thus a root that is not on
 * disk gives no directory at an unexpected place, and the sandbox starts with
 * no cpu files. The failure is a degradation, not an error: the thread env
 * still limits each library, but `detectCores()` and `os.cpu_count()` report
 * the host.
 */
async function writeCpuFiles(
    dir: string,
    files: { readonly online: string; readonly cpuinfo: string | undefined },
    logger: Logger,
    sandboxId: string,
): Promise<string[]> {
    const ignoreExists = (cause: NodeJS.ErrnoException): void => {
        if (cause.code !== "EEXIST") throw cause;
    };
    try {
        await mkdir(dirname(dir)).catch(ignoreExists);
        await mkdir(dir).catch(ignoreExists);
        const online = join(dir, "online");
        await writeFile(online, files.online);
        const binds = [`${online}:${CPU_ONLINE_PATH}:ro`];
        if (files.cpuinfo !== undefined) {
            const cpuinfo = join(dir, "cpuinfo");
            await writeFile(cpuinfo, files.cpuinfo);
            binds.push(`${cpuinfo}:${CPUINFO_PATH}:ro`);
        }
        return binds;
    } catch (cause) {
        logger.warn("cpu files not written — the sandbox reports the cores of the host", { sandboxId, dir, cause });
        return [];
    }
}

async function pollHealth(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastErr: unknown;
    while (Date.now() < deadline) {
        try {
            const res = await fetchImpl(url);
            if (res.status === 200) return;
            lastErr = new Error(`/health returned ${res.status}`);
        } catch (err) {
            lastErr = err;
        }
        await sleep(HEALTH_POLL_MS);
    }
    throw new Error(`sandbox /health did not return 200 within ${timeoutMs}ms: ${errorMessageOf(lastErr) ?? textOf(lastErr)}`);
}

/**
 * The silence after which a call to the engine fails. Each call of this client is a short API call, but an engine
 * that hangs, for example Docker Desktop after a sleep of the host, answers none of them. With no bound, the spawn
 * of a lease then waits forever. The failure takes the path of a failed create.
 */
export const ENGINE_CALL_TIMEOUT_MS = 60_000;

/**
 * dockerode connection options: the timeout of each call, and the engine socket when one is configured. With no
 * socket, dockerode keeps its default resolution (`DOCKER_HOST`, then the default Docker socket). A set
 * `engineSocketPath` dials that unix socket instead (a Docker daemon or a podman Docker-compat socket).
 */
export function engineConnectionOptions(engineSocketPath: string | undefined, timeoutMs: number = ENGINE_CALL_TIMEOUT_MS): Docker.DockerOptions {
    return engineSocketPath === undefined ? { timeout: timeoutMs } : { socketPath: engineSocketPath, timeout: timeoutMs };
}

/**
 * Create the container, or adopt the one already standing under this
 * checkpointed name on a recovery re-run. Any create failure triggers an
 * inspect of the name: engines disagree on the duplicate-name status (Docker
 * answers 409, podman's compat API 500), so the reconcile keys on whether a
 * container stands under the name, not on a status code. A standing container
 * this workflow owns is adopted as-is if running, removed and recreated if
 * stopped; one owned by a different workflow is a refused name collision — never
 * adopt or remove someone else's container. When no container stands, the
 * failure was not a name collision and the original create error is returned;
 * the inspect's own failure is never surfaced, so a transient engine outage
 * (both calls fail) still reports the create failure.
 */
async function createOrAdopt(
    docker: DockerEngine,
    createOpts: ContainerCreateOptions,
    name: string,
    ownerWorkflowId: string,
    createFailed: (status: number | undefined, cause: unknown) => SandboxError,
    logger: Logger,
): Promise<Result<{ container: EngineContainer; alreadyRunning: boolean; adoptedEnv?: readonly string[] }, SandboxError>> {
    const created = await trySandbox(() => docker.createContainer(createOpts), createFailed);
    if (created.isOk()) return ok({ container: created.value, alreadyRunning: false });

    const existing = docker.getContainer(name);
    const inspected = await trySandbox(() => existing.inspect(), createFailed);
    // No container stands under the name → the create failure was not a name
    // collision, so surface the original create error rather than the inspect's.
    if (inspected.isErr()) return err(created.error);
    const info = inspected.value;

    const owner = info.Config?.Labels?.[OWNER_WORKFLOW_LABEL];
    if (owner !== ownerWorkflowId) {
        return err({ type: "name_conflict", op: "docker.createSandbox", sandboxId: name, owner: owner ?? null });
    }
    // Both mutating reconcile outcomes are logged: adoption reuses a container the
    // current attempt did not create, so without a record here nothing ties the
    // step's sandbox back to the prior attempt that made it.
    if (info.State.Running) {
        logger.info("adopted standing container on recovery re-run", { sandboxId: name, ownerWorkflowId });
        return ok({ container: existing, alreadyRunning: true, adoptedEnv: info.Config?.Env });
    }

    const removed = await removeContainerIgnoreMissing(docker, name);
    if (removed.isErr()) return err(removed.error);
    const recreated = await trySandbox(() => docker.createContainer(createOpts), createFailed);
    if (recreated.isErr()) return err(recreated.error);
    logger.info("removed stopped prior attempt and recreated", { sandboxId: name, ownerWorkflowId });
    return ok({ container: recreated.value, alreadyRunning: false });
}

function removeContainerIgnoreMissing(docker: DockerEngine, sandboxId: string): ResultAsync<void, SandboxError> {
    return trySandbox(
        async () => {
            const container = docker.getContainer(sandboxId);
            await container.stop({ t: 5 }).catch(() => {});
            await container.remove({ force: true, v: true }).catch(() => {});
        },
        (status, cause) => ({
            type: "teardown_failed",
            op: "docker.teardown",
            sandboxId,
            status,
            cause,
        }),
    ).orElse((e) =>
        // A 404 means the container is already gone — an idempotent success.
        statusOf(e) === 404 ? ok(undefined) : err(e),
    );
}

export function createDockerSandboxOps(config: DockerClientConfig): {
    createSandbox(session: SpawnSession, spec: SandboxSpec, identity: SandboxIdentity, hostLabels: SandboxLabels): ResultAsync<SandboxRef, SandboxError>;
    teardown(ref: SandboxRef): ResultAsync<void, SandboxError>;
    teardownById(sandboxId: string): ResultAsync<void, SandboxError>;
    isAlive(ref: SandboxRef): ResultAsync<SandboxLiveness, SandboxError>;
    isAliveById(sandboxId: string): ResultAsync<SandboxLiveness, SandboxError>;
    listManagedSandboxes(): ResultAsync<ManagedSandbox[], SandboxError>;
} {
    // The injected test instance wins; otherwise a configured socket dials that
    // engine and an unset one keeps the default resolution of dockerode.
    const docker = config.docker ?? new Docker(engineConnectionOptions(config.engineSocketPath, config.engineCallTimeoutMs));
    const logger = (config.logger ?? createNoopLogger()).named("docker-client");
    const fetchImpl = config.fetch ?? fetch;
    const readHostCpuinfo = config.readHostCpuinfo ?? readHostCpuinfoOnce;
    const workload = workloadIdentityOf(config.executor);
    /** The cpu directory of each sandbox that this process wrote, for `teardown`. */
    const cpuDirs = new Map<string, string>();

    return {
        createSandbox(session, spec, identity, hostLabels) {
            return new ResultAsync(
                (async () => {
                    const { sandboxId } = identity;
                    const resource = scopeResource(session.scope);
                    const analysisId = resource.resourceId;
                    const coords = mountCoordsOf(session, spec);

                    // Farm resolution comes before any container work: a resolver
                    // refusal and a resolver throw refuse the whole call, and no
                    // container is made. The reason of the embedder rides in the error.
                    let farm;
                    if (config.libStorePath) {
                        const resolved = await resolveFarmSource(config.farmSource, resource, "docker.createSandbox");
                        if (resolved.isErr()) return err(resolved.error);
                        farm = resolved.value;
                    }

                    // The `inflexa.lock` gate runs at each create: the store may have
                    // gone away, or the farm may be half-written. The failure has two
                    // outcomes. Under the declared fact the call refuses with
                    // `farm_unusable` before any container work, and it logs nothing:
                    // the returned value carries the reason, and the consumer logs the
                    // throw, thus a warning here would record the one fault twice.
                    // Without the fact it degrades — both store mounts drop, the
                    // container is still made, and the sandbox reports the store as
                    // unavailable. That drop is otherwise silent, thus it is warned.
                    let libsMounted = false;
                    if (config.libStorePath && farm) {
                        const lock = readFarmLock(farm.farmPath);
                        libsMounted = lock.isOk();
                        if (lock.isErr() && config.packageStore === "required") {
                            return err({
                                type: "farm_unusable",
                                op: "docker.createSandbox",
                                analysisId,
                                farmPath: farm.farmPath,
                                lockPath: lock.error.lockPath,
                                lockError: lock.error.type,
                                cause: lock.error.cause,
                            });
                        }
                        if (lock.isErr()) {
                            logger.warn(
                                "the farm of the analysis has no usable inflexa.lock at sandbox creation — mounting no package store (sandbox degrades to available:false)",
                                { libStorePath: config.libStorePath, farmPath: farm.farmPath, lockError: lock.error.type, sandboxId },
                            );
                        }
                    }

                    // The cache path is the one farm value with no gate of its
                    // own: the lock gate proves `farmPath`, and this bind string
                    // would carry a malformed cache path verbatim. An unusable
                    // value degrades to no cache mount — the rule of a missing
                    // one — because the entrypoint fallback covers the caches.
                    const cacheBindable = farm?.cachePath !== undefined && farm.cachePath.startsWith("/") && !farm.cachePath.includes(":");
                    if (farm?.cachePath !== undefined && !cacheBindable) {
                        logger.warn("the farm cache path cannot ride a docker bind — mounting no cache", {
                            cachePath: farm.cachePath,
                            sandboxId,
                        });
                    }

                    // Re-checked here too, so a ref store installed after boot is mounted into
                    // the next sandbox. Unlike libs, a missing ref store is NOT warned: a missing
                    // lib store is a degradation (it was configured and working, then broke),
                    // whereas a missing ref store is the normal cold state — the user simply has
                    // not installed reference data yet — and warning on every create would be
                    // noise. A store that appears mid-session is picked up by the next create.
                    const refBinds: string[] = [];
                    const resolveRefStores = config.resolveRefStores;
                    if (resolveRefStores !== undefined) {
                        const resolvedRefs = await trySandbox(
                            () => resolveRefStores(session),
                            (status, cause) => ({
                                type: "container_create_failed",
                                op: "docker.resolveRefStores",
                                sandboxId,
                                status,
                                cause,
                            }),
                        );
                        if (resolvedRefs.isErr()) return err(resolvedRefs.error);
                        const { writable, readOnly } = resolvedRefs.value;
                        for (const mount of [...(writable !== undefined ? [writable] : []), ...readOnly]) {
                            if (refStoreUsable(mount.hostPath)) {
                                refBinds.push(`${mount.hostPath}:${refMountContainerPath(mount.mountName)}:ro`);
                            }
                        }
                    } else if (config.refStorePath && refStoreUsable(config.refStorePath)) {
                        refBinds.push(`${config.refStorePath}:${REFS_CONTAINER_PATH}:ro`);
                    }

                    const plan = buildMountPlan(
                        coords,
                        {
                            libs: libsMounted,
                            refs: refBinds.length > 0,
                            toolchainSource: config.toolchainSource,
                            cache: cacheBindable,
                        },
                        spec.readMounts,
                    );

                    const hostTreePath = spec.readMounts.ownRoot;
                    // `tailWritePrefix` (not a raw `join`) so the RW bind source runs through
                    // the same validation as the pre-created write tree — a crafted stepId or
                    // a crafted tail cannot escape the resolved root into the container. The
                    // tail is the step directory, or the one the caller declared.
                    const write = sandboxWriteTail(coords);
                    // The same floor as `threadLimitEnv`: a fractional cpu request is one cpu.
                    const threads = Math.max(1, Math.floor(spec.resources.cpu));
                    const cpuinfo = await readHostCpuinfo();
                    if (cpuinfo === undefined) {
                        logger.debug("no host /proc/cpuinfo — the sandbox gets the online file only", { sandboxId });
                    }
                    // Next to the workspace root, not under it: the root is bound read-only
                    // at `/{analysisId}`, and a file under it is visible in the sandbox.
                    const cpuDir = join(dirname(hostTreePath), CPU_FILES_DIR, sandboxId);
                    const cpuBinds = await writeCpuFiles(cpuDir, cpuFiles(threads, cpuinfo), logger, sandboxId);
                    if (cpuBinds.length > 0) cpuDirs.set(sandboxId, cpuDir);
                    // The farm bind comes after the store bind, thus the nesting is
                    // stable; the cache bind comes after the two store binds.
                    const binds = [
                        `${hostTreePath}:${plan.readonlyTreePath}:ro`,
                        ...(write && plan.writableStepPath
                            ? [`${tailWritePrefix({ workspaceRoot: hostTreePath, tail: write.tail })}:${plan.writableStepPath}:rw`]
                            : []),
                        ...(libsMounted && config.libStorePath ? [`${config.libStorePath}:${String(plan.libsPath)}:ro`] : []),
                        ...(libsMounted && farm && plan.farmPath ? [`${farm.farmPath}:${plan.farmPath}:ro`] : []),
                        ...(libsMounted && cacheBindable && farm?.cachePath && plan.cachePath ? [`${farm.cachePath}:${plan.cachePath}:rw`] : []),
                        ...refBinds,
                        `${tailWritePrefix({ workspaceRoot: hostTreePath, tail: plan.recordTail })}:${plan.recordsPath}:rw`,
                        ...cpuBinds,
                        ...plan.indexRootMounts.map((indexRoot) => `${indexRoot.hostPath}:${indexRoot.containerPath}:ro`),
                        ...plan.siblingMounts.map((sibling) => `${sibling.hostPath}:${sibling.containerPath}:ro`),
                    ];
                    // The exec records of another analysis stay hidden under an empty read-only directory.
                    const shadows = Object.fromEntries(
                        plan.siblingMounts.flatMap((sibling) => (sibling.privatePath === undefined ? [] : [[sibling.privatePath, "ro,size=4k"]])),
                    );

                    const createFailed = (status: number | undefined, cause: unknown): SandboxError => ({
                        type: "container_create_failed",
                        op: "docker.createSandbox",
                        sandboxId,
                        status,
                        cause,
                    });

                    const image = spec.image ?? config.image;
                    const mintedToken = mintExecToken();

                    const limits = spec.resources;

                    // The firewall flag makes the root entrypoint install the egress block
                    // before it drops to the workload user. Only the executor fact names
                    // that user, and only this call sets the exec token: each key that
                    // the harness sets leaves the extra env of the spec, also when this
                    // call sets no such key.
                    //
                    // Composed as one record, not as a list of `K=V`. A duplicate key in
                    // the Env array resolves at the libc that scans `environ`, thus the
                    // later spread must win here, not there.
                    const env = Object.entries({
                        SANDBOX_EGRESS_FIREWALL: "1",
                        ...threadLimitEnv(limits),
                        ...plan.env,
                        ...withoutHarnessEnv(spec.extraEnv),
                        ...workload.env,
                        [EXEC_TOKEN_ENV]: mintedToken,
                    }).map(([k, v]) => `${k}=${v}`);

                    const createOpts: ContainerCreateOptions = {
                        name: sandboxId,
                        Image: image,
                        Env: env,
                        User: SANDBOX_ROOT_USER,
                        WorkingDir: plan.workingDir,
                        Labels: mergeLabels(hostLabels, { ...harnessLabels(session, sandboxId), [OWNER_WORKFLOW_LABEL]: spec.ownerWorkflowId }),
                        ExposedPorts: { [`${SANDBOX_SERVER_PORT}/tcp`]: {} },
                        HostConfig: {
                            Binds: binds,
                            Tmpfs: Object.keys(shadows).length > 0 ? shadows : undefined,
                            // Published to loopback only: the host reaches `/exec`, the LAN cannot.
                            PortBindings: {
                                [`${SANDBOX_SERVER_PORT}/tcp`]: [{ HostIp: SANDBOX_PORT_HOST_IP, HostPort: "0" }],
                            },
                            CapDrop: ["ALL"],
                            // The ROOT entrypoint gets exactly what its privileged setup needs:
                            // NET_ADMIN to install the egress iptables rules, SETUID/SETGID for
                            // the setpriv uid/gid drop to the workload user (setresuid/setresgid
                            // fail EPERM without them), and SETPCAP to apply setpriv's
                            // `--bounding-set=-all`. The entrypoint drops all of them before the
                            // workload runs — the workload's capability sets end empty — and
                            // `no-new-privileges` prevents regaining any.
                            CapAdd: ["NET_ADMIN", "SETUID", "SETGID", "SETPCAP"],
                            SecurityOpt: ["no-new-privileges", ...workload.securityOpt],
                            UsernsMode: workload.usernsMode,
                            Annotations: workload.annotations,
                            NanoCpus: Math.round(limits.cpu * 1e9),
                            Memory: limits.memoryGb * 1024 ** 3,
                            // `Memory` alone lets the container swap as much again. A fork
                            // storm then thrashes for minutes, and sandbox-server stops to
                            // answer. With no swap the OOM killer removes the largest fork in
                            // seconds, and sandbox-server survives. K8s runs with no swap.
                            MemorySwap: limits.memoryGb * 1024 ** 3,
                            PidsLimit: SANDBOX_PIDS_LIMIT,
                            AutoRemove: false,
                        },
                    };
                    if (config.platform !== undefined) createOpts.platform = config.platform;

                    const sandbox = await createOrAdopt(docker, createOpts, sandboxId, spec.ownerWorkflowId, createFailed, logger);
                    if (sandbox.isErr()) return err(sandbox.error);
                    if (!sandbox.value.alreadyRunning) {
                        const started = await trySandbox(() => sandbox.value.container.start(), createFailed);
                        if (started.isErr()) return err(started.error);
                    }

                    const inspected = await trySandbox(() => sandbox.value.container.inspect(), createFailed);
                    if (inspected.isErr()) return err(inspected.error);
                    const hostPort = inspected.value.NetworkSettings.Ports?.[`${SANDBOX_SERVER_PORT}/tcp`]?.[0]?.HostPort;
                    if (!hostPort) {
                        // A container we cannot reach is useless; stop and remove it so a retry
                        // starts clean rather than colliding with an unroutable name.
                        (await removeContainerIgnoreMissing(docker, sandboxId)).unwrapOr(undefined);
                        return err(createFailed(undefined, new Error(`DockerSandbox: no host port mapped for ${SANDBOX_SERVER_PORT}/tcp on ${sandboxId}`)));
                    }

                    const host = SANDBOX_PORT_HOST_IP;
                    const port = Number(hostPort);
                    const healthy = await trySandbox(() => pollHealth(fetchImpl, `http://${host}:${port}/health`, HEALTH_TIMEOUT_MS), createFailed);
                    if (healthy.isErr()) return err(healthy.error);

                    // An adopted container runs with the token of the attempt that made it, and a new token
                    // would not match its server. A container from before the token gives none, and the
                    // exec then refuses the machine.
                    const execToken = sandbox.value.alreadyRunning ? tokenOfEnv(sandbox.value.adoptedEnv) : mintedToken;
                    const ref: SandboxRef = {
                        sandboxId,
                        host,
                        port,
                        backend: "docker",
                        execToken,
                    };
                    return ok(ref);
                })(),
            );
        },

        teardown(ref) {
            return teardownSandbox(ref.sandboxId);
        },

        teardownById(sandboxId) {
            return teardownSandbox(sandboxId);
        },

        listManagedSandboxes() {
            return trySandbox(
                () =>
                    docker.listContainers({
                        all: true,
                        filters: { label: [`${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}`] },
                    }),
                (status, cause) => ({
                    type: "liveness_failed",
                    op: "docker.listManagedSandboxes",
                    status,
                    cause,
                }),
            ).map((containers) =>
                containers
                    .map((c) => {
                        const labels = c.Labels ?? {};
                        return {
                            sandboxId: labels[SANDBOX_ID_LABEL] ?? "",
                            // Docker label values are unconstrained, so the id is stored verbatim.
                            ownerWorkflowId: labels[OWNER_WORKFLOW_LABEL] ?? null,
                            // Docker reports `Created` as unix seconds.
                            createdAtMs: typeof c.Created === "number" ? c.Created * 1000 : null,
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

    /**
     * Remove the container, then the cpu files that this process wrote for it.
     * A failure of the file removal does not fail the teardown: the container is
     * gone, and a stale small directory is not a risk to a later sandbox.
     */
    function teardownSandbox(sandboxId: string): ResultAsync<void, SandboxError> {
        return removeContainerIgnoreMissing(docker, sandboxId).map(async () => {
            const cpuDir = cpuDirs.get(sandboxId);
            if (cpuDir === undefined) return;
            cpuDirs.delete(sandboxId);
            await rm(cpuDir, { recursive: true, force: true }).catch((cause: unknown) => {
                logger.debug("cpu files not removed", { sandboxId, cpuDir, cause });
            });
        });
    }

    function isAliveById(sandboxId: string): ResultAsync<SandboxLiveness, SandboxError> {
        return trySandbox(
            async () => {
                const info = await docker.getContainer(sandboxId).inspect();
                const oomKilled = info.State.OOMKilled === true;
                // A running container is a reachable sandbox: the host dials its
                // published loopback port directly.
                return { alive: info.State.Running === true, oomKilled };
            },
            (status, cause) => ({
                type: "liveness_failed",
                op: "docker.isAlive",
                sandboxId,
                status,
                cause,
            }),
        ).orElse((e) =>
            // dockerode throws 404 for a missing container — observably dead.
            statusOf(e) === 404 ? ok({ alive: false, oomKilled: false }) : err(e),
        );
    }
}
