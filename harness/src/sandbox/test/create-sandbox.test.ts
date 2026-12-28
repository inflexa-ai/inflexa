/**
 * Unit tests for the sandbox client factory: the step-tree and records-directory
 * pre-creation, the spawn refusals, and the toolchain declaration. Pure
 * composition — no DBOS.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { err, errAsync, okAsync } from "neverthrow";

import { createSandboxClient, precreateRecordDir, precreateStepTree } from "../create-sandbox.js";
import * as dockerClient from "../docker-client.js";
import { keyedSandboxIdentity } from "../identity.js";
import * as k8sClient from "../k8s-client.js";
import { SandboxFailure as BarrelSandboxFailure } from "@inflexa-ai/harness";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { MountPlanCoords } from "../mount-plan.js";
import { describeSandboxError, keepSuspendingRefusal, SandboxFailure, type SandboxError } from "../sandbox-error.js";
import type { FarmSource, SandboxLabels, SandboxSpec } from "../types.js";
import type { RunSession, SpawnSession } from "../../auth/types.js";
import { splitSpawn } from "../__fixtures__/spawn.js";
import { presentAt } from "../../lib/present.js";

const RECORD_TAIL = ".sandbox/exec-records/0123456789abcdef";

/** The composed client never drives the backend ops in these tests; each member throws, so a surprise call fails the test. */
function unusedOps(): ReturnType<typeof k8sClient.createK8sSandboxOps> {
    const unreachable = (): never => {
        throw new Error("ops: not driven by the create-sandbox-client tests");
    };
    return {
        createSandbox: unreachable,
        teardown: unreachable,
        teardownById: unreachable,
        waitUntilGone: unreachable,
        isAlive: unreachable,
        isAliveById: unreachable,
        listManagedSandboxes: unreachable,
    };
}

describe("precreateStepTree — step-tree access mode", () => {
    let root: string;
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "harness-steptree-"));
    });
    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const meta: MountPlanCoords = {
        runId: "run-1",
        stepId: "step-a",
        analysisId: "an-1",
        recordTail: RECORD_TAIL,
    };
    const deps = (stepTreeAccess?: "world-writable") => ({ ownRoot: root, stepTreeAccess });
    const stepDir = () => join(root, "runs", "run-1", "step-a");
    const workDir = () => join(stepDir(), "work");
    /** POSIX permission bits, with the file-type bits masked off. */
    const modeOf = async (p: string): Promise<number> => (await stat(p)).mode & 0o777;

    test("world-writable: a fresh work directory ends world-writable, and it holds no subdirectory", async () => {
        await precreateStepTree(deps("world-writable"), meta);

        expect(await modeOf(workDir())).toBe(0o777);
        expect(await readdir(workDir())).toEqual([]);
        // The loosening is scoped to the work directory — the step directory, where the host writes the summary, keeps its default mode.
        expect(await modeOf(stepDir())).not.toBe(0o777);
        expect(await modeOf(join(root, "runs"))).not.toBe(0o777);
    });

    test("world-writable: a pre-existing work directory left with a default mode is re-moded on replay", async () => {
        // A prior attempt: the directory already stands with a non-world-writable mode.
        await mkdir(workDir(), { recursive: true, mode: 0o700 });
        expect(await modeOf(workDir())).not.toBe(0o777);

        await precreateStepTree(deps("world-writable"), meta);

        expect(await modeOf(workDir())).toBe(0o777);
    });

    test("unset: the work directory mode matches a plain mkdir — no world-write loosening", async () => {
        await precreateStepTree(deps(undefined), meta);

        // Control for this process's umask: what a bare recursive mkdir yields.
        const control = join(root, "control");
        await mkdir(control, { recursive: true });
        const defaultMode = await modeOf(control);

        expect(await modeOf(workDir())).toBe(defaultMode);
    });

    test("read-only meta pre-creates nothing to re-mode", async () => {
        await precreateStepTree(deps("world-writable"), { ...meta, readOnly: true });

        // The read-only path returns before creating or chmodding any step tree.
        await expect(stat(stepDir())).rejects.toThrow();
    });

    /** A declared write tail: one workspace-relative directory in place of the step directory. */
    const TAIL = "report-sessions/thread-1/derived";
    const tailDir = () => join(root, "report-sessions", "thread-1", "derived");

    test("a declared tail makes that one directory, and no step tree", async () => {
        await precreateStepTree(deps(undefined), { ...meta, writableTail: TAIL });

        expect((await stat(tailDir())).isDirectory()).toBe(true);
        expect(await readdir(tailDir())).toEqual([]);
        // The step tree of the coordinates is never made, because the tail took its place.
        await expect(stat(stepDir())).rejects.toThrow();
    });

    test("world-writable: a declared tail ends world-writable", async () => {
        await precreateStepTree(deps("world-writable"), { ...meta, writableTail: TAIL });

        expect(await modeOf(tailDir())).toBe(0o777);
        // The loosening is scoped to the tail — its ancestors keep default modes.
        expect(await modeOf(join(root, "report-sessions"))).not.toBe(0o777);
    });

    test("a crafted tail escapes nothing, because the builder refuses it first", async () => {
        await expect(precreateStepTree(deps(undefined), { ...meta, writableTail: "../escape" })).rejects.toThrow("Invalid writableTail");
        await expect(precreateStepTree(deps(undefined), { ...meta, writableTail: TAIL, readOnly: true })).rejects.toThrow("read-only sandbox cannot");
        await expect(stat(join(root, "..", "escape"))).rejects.toThrow();
    });
});

describe("precreateRecordDir — the records directory of the lease", () => {
    let root: string;
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "harness-records-"));
    });
    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const coords: MountPlanCoords = { runId: "run-1", stepId: "step-a", analysisId: "an-1", recordTail: RECORD_TAIL };
    const deps = (stepTreeAccess?: "world-writable") => ({ ownRoot: root, stepTreeAccess });
    const modeOf = async (p: string): Promise<number> => (await stat(p)).mode & 0o777;

    test("makes the records directory under the workspace root, also for a read-only sandbox", async () => {
        await precreateRecordDir(deps(undefined), { ...coords, readOnly: true });
        expect((await stat(join(root, RECORD_TAIL))).isDirectory()).toBe(true);
    });

    test("world-writable: the records directory ends world-writable, and its ancestors keep their modes", async () => {
        await precreateRecordDir(deps("world-writable"), coords);
        expect(await modeOf(join(root, RECORD_TAIL))).toBe(0o777);
        expect(await modeOf(join(root, ".sandbox"))).not.toBe(0o777);
    });

    test("a crafted record tail escapes nothing", async () => {
        await expect(precreateRecordDir(deps(undefined), { ...coords, recordTail: "../escape" })).rejects.toThrow("Invalid");
        await expect(stat(join(root, "..", "escape"))).rejects.toThrow();
    });
});

describe("createSandboxClient — the k8s libs root threading", () => {
    test("libStorePvcRoot reaches the k8s ops, so the host-side lock gate can run", () => {
        // The forward is one optional field: tsc cannot catch its absence, and
        // under a `fixed` farm source it carries the ONLY lock gate. The spy
        // asserts the composed backend config instead of faking a cluster,
        // because the factory forwards no test API seams.
        const logger = createNoopLogger();
        let captured: k8sClient.K8sClientConfig | null = null;
        const spy = spyOn(k8sClient, "createK8sSandboxOps").mockImplementation((cfg) => {
            captured = cfg;
            // The client is never used — the test ends at the composed config.
            return unusedOps();
        });
        const readCaptured = (): k8sClient.K8sClientConfig | null => captured;
        try {
            createSandboxClient({
                env: { backend: "k8s", namespace: "sandbox" },
                disk: { requestGb: 10, limitGb: 50 },
                image: "sandbox-base:latest",
                resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
                sessionPvc: "cortex-sessions",
                sessionPvcRoot: "/sessions",
                libStorePvc: "cortex-libs",
                libStorePvcRoot: "/mnt/libs",
                farmSource: { kind: "fixed", location: { farmPath: "farms/catalog" } },
                logger,
            });

            const composed = readCaptured();
            if (composed === null) throw new Error("the composed k8s config is absent");
            expect(composed.libStorePvcRoot).toBe("/mnt/libs");
            expect(composed.libStorePvc).toBe("cortex-libs");
            // The same reference, not a copy: the lock-gate warning must reach
            // the embedder's sink, never the no-op fallback.
            expect(composed.logger).toBe(logger);
        } finally {
            spy.mockRestore();
        }
    });
});

describe("createSandboxClient — the required-store fact", () => {
    const FIXED: FarmSource = { kind: "fixed", location: { farmPath: "farms/catalog" } };
    const base = {
        image: "sandbox-base:latest",
        resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
    };

    test("the fact reaches both backend ops, so each gate can refuse instead of degrade", () => {
        // One optional field on each backend config: tsc cannot catch its
        // absence, and without the forward the gate silently keeps degrading.
        let k8sConfig: k8sClient.K8sClientConfig | null = null;
        let dockerConfig: dockerClient.DockerClientConfig | null = null;
        const k8sSpy = spyOn(k8sClient, "createK8sSandboxOps").mockImplementation((cfg) => {
            k8sConfig = cfg;
            return unusedOps();
        });
        const dockerSpy = spyOn(dockerClient, "createDockerSandboxOps").mockImplementation((cfg) => {
            dockerConfig = cfg;
            return unusedOps();
        });
        const readK8s = (): k8sClient.K8sClientConfig | null => k8sConfig;
        const readDocker = (): dockerClient.DockerClientConfig | null => dockerConfig;
        try {
            createSandboxClient({
                ...base,
                env: { backend: "k8s", namespace: "sandbox" },
                disk: { requestGb: 10, limitGb: 50 },
                sessionPvc: "cortex-sessions",
                sessionPvcRoot: "/sessions",
                libStorePvc: "cortex-libs",
                libStorePvcRoot: "/mnt/libs",
                farmSource: FIXED,
                packageStore: "required",
            });
            createSandboxClient({
                ...base,
                env: { backend: "docker", namespace: "default" },
                libStorePath: "/mnt/libs",
                farmSource: FIXED,
                packageStore: "required",
            });

            const k8sObserved = readK8s();
            if (k8sObserved === null) throw new Error("the composed k8s config is absent");
            expect(k8sObserved.packageStore).toBe("required");
            const dockerObserved = readDocker();
            if (dockerObserved === null) throw new Error("the composed docker config is absent");
            expect(dockerObserved.packageStore).toBe("required");
        } finally {
            k8sSpy.mockRestore();
            dockerSpy.mockRestore();
        }
    });

    test("a docker client with no lib store cannot prove the fact, and composition refuses", () => {
        expect(() =>
            createSandboxClient({
                ...base,
                env: { backend: "docker", namespace: "default" },
                farmSource: FIXED,
                packageStore: "required",
            }),
        ).toThrow("libStorePath");
    });

    test("a k8s client with no libs PVC cannot prove the fact, and composition refuses", () => {
        expect(() =>
            createSandboxClient({
                ...base,
                env: { backend: "k8s", namespace: "sandbox" },
                disk: { requestGb: 10, limitGb: 50 },
                sessionPvc: "cortex-sessions",
                sessionPvcRoot: "/sessions",
                farmSource: FIXED,
                packageStore: "required",
            }),
        ).toThrow("libStorePvc");
    });

    test("a k8s fixed farm source with no libs mountpoint has no gate at all, and composition refuses", () => {
        expect(() =>
            createSandboxClient({
                ...base,
                env: { backend: "k8s", namespace: "sandbox" },
                disk: { requestGb: 10, limitGb: 50 },
                sessionPvc: "cortex-sessions",
                sessionPvcRoot: "/sessions",
                libStorePvc: "cortex-libs",
                farmSource: FIXED,
                packageStore: "required",
            }),
        ).toThrow("libStorePvcRoot");
    });

    test("a k8s per-analysis source with no libs mountpoint composes, because the resolver owes the proof", () => {
        const spy = spyOn(k8sClient, "createK8sSandboxOps").mockImplementation(() => unusedOps());
        try {
            expect(() =>
                createSandboxClient({
                    ...base,
                    env: { backend: "k8s", namespace: "sandbox" },
                    disk: { requestGb: 10, limitGb: 50 },
                    sessionPvc: "cortex-sessions",
                    sessionPvcRoot: "/sessions",
                    libStorePvc: "cortex-libs",
                    farmSource: { kind: "per-analysis", resolve: () => Promise.resolve({ kind: "available", location: { farmPath: "farms/an-1" } }) },
                    packageStore: "required",
                }),
            ).not.toThrow();
        } finally {
            spy.mockRestore();
        }
    });
});

describe("createSandboxClient — a spawn failure is a value", () => {
    test("a backend refusal reaches the caller as an err, and the split throws it as a SandboxFailure with the description", async () => {
        const root = await mkdtemp(join(tmpdir(), "harness-seam-"));
        const variant: SandboxError = {
            type: "farm_unusable",
            op: "docker.createSandbox",
            analysisId: "an-1",
            farmPath: "/mnt/libs/farms/catalog",
            lockPath: "/mnt/libs/farms/catalog/inflexa.lock",
            lockError: "lock_invalid",
            cause: new Error("Unexpected token o in JSON at position 1"),
        };
        const spy = spyOn(dockerClient, "createDockerSandboxOps").mockImplementation(() => ({ ...unusedOps(), createSandbox: () => errAsync(variant) }));
        try {
            const client = createSandboxClient({
                env: { backend: "docker", namespace: "default" },
                image: "sandbox-base:latest",
                resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
                libStorePath: "/mnt/libs",
                farmSource: { kind: "fixed", location: { farmPath: "/mnt/libs/farms/catalog" } },
                packageStore: "required",
            });

            const failed = (
                await client.createSandbox(
                    ...splitSpawn({
                        runId: "run-1",
                        stepId: "step-a",
                        analysisId: "an-1",
                        leaseId: "sandboxlease:an-1:run-1-0:1",
                        recordTail: RECORD_TAIL,
                        resources: { cpu: 1, memoryGb: 1 },
                        readMounts: { ownRoot: root, indexRoots: [], siblings: [] },
                    }),
                    keyedSandboxIdentity("run-1", "lease#1"),
                )
            )._unsafeUnwrapErr();
            expect(failed).toBe(variant);

            let thrown: unknown;
            try {
                keepSuspendingRefusal(err(failed))._unsafeUnwrap();
            } catch (e) {
                thrown = e;
            }
            expect(thrown).toBeInstanceOf(SandboxFailure);
            // The barrel hands an embedder the same class, thus its `instanceof`
            // holds without a deep import.
            expect(thrown).toBeInstanceOf(BarrelSandboxFailure);
            if (!(thrown instanceof SandboxFailure)) throw new Error("expected a SandboxFailure");
            const failure = thrown;
            // The message is the whole description — the head and the reason of
            // the cause — not the bare `type` a `ResultError` would render.
            expect(failure.message).toBe(describeSandboxError(variant));
            expect(failure.message).toContain("Unexpected token o in JSON");
            expect(failure.cause).toBe(variant);
            expect(failure.error).toBe(variant);
        } finally {
            spy.mockRestore();
            await rm(root, { recursive: true, force: true });
        }
    });
});

describe("createSandboxClient — the executor fact", () => {
    const SPAWN = {
        runId: "run-1",
        stepId: "step-a",
        analysisId: "an-1",
        leaseId: "sandboxlease:an-1:run-1-0:1",
        recordTail: RECORD_TAIL,
        resources: { cpu: 1, memoryGb: 1 },
    };
    const REF = { sandboxId: "sbx-1", host: "127.0.0.1", port: 8765, backend: "docker" as const };
    const modeOf = async (p: string): Promise<number> => (await stat(p)).mode & 0o777;

    let root: string;
    const ownSpawn = () => ({ ...SPAWN, readMounts: { ownRoot: root, indexRoots: [], siblings: [] } });
    let captured: dockerClient.DockerClientConfig | null;
    let spy: ReturnType<typeof spyOn<typeof dockerClient, "createDockerSandboxOps">>;
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "harness-executor-"));
        captured = null;
        spy = spyOn(dockerClient, "createDockerSandboxOps").mockImplementation((cfg) => {
            captured = cfg;
            return { ...unusedOps(), createSandbox: () => okAsync(REF) };
        });
    });
    afterEach(async () => {
        spy.mockRestore();
        await rm(root, { recursive: true, force: true });
    });

    const spawnWith = async (executor: Parameters<typeof createSandboxClient>[0]["executor"]): Promise<void> => {
        const client = createSandboxClient({
            env: { backend: "docker", namespace: "default" },
            image: "sandbox-base:latest",
            resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
            farmSource: { kind: "fixed", location: { farmPath: "/mnt/libs/farms/catalog" } },
            executor,
        });
        (await client.createSandbox(...splitSpawn(ownSpawn()), keyedSandboxIdentity("run-1", "lease#1")))._unsafeUnwrap();
    };
    const workDir = (): string => join(root, "runs/run-1/step-a/work");

    test("the fact reaches the docker backend", async () => {
        const executor = { kind: "rootless-podman", selinux: true, keepId: "user-and-groups" } as const;
        await spawnWith(executor);
        // A read through a function: the spy assigns `captured` in a closure, which the narrowing of tsc cannot see.
        const readCaptured = (): dockerClient.DockerClientConfig | null => captured;
        expect(readCaptured()?.executor).toEqual(executor);
    });

    test("a rootful engine leaves the step tree and the records directory as the host made them", async () => {
        await spawnWith({ kind: "rootful", user: { uid: 1234, gid: 1234, groups: [] }, selinux: false });
        expect(await modeOf(workDir())).not.toBe(0o777);
        expect(await modeOf(join(root, RECORD_TAIL))).not.toBe(0o777);
    });

    test("a VM engine that shows the host owner opens the step tree and the records directory", async () => {
        await spawnWith({ kind: "vm", bindOwnership: "host-preserved" });
        expect(await modeOf(workDir())).toBe(0o777);
        expect(await modeOf(join(root, RECORD_TAIL))).toBe(0o777);
    });
});

describe("createSandboxClient — the label hook", () => {
    type BackendCall = {
        readonly session: SpawnSession;
        readonly spec: SandboxSpec;
        readonly hostLabels: SandboxLabels;
    };

    const SPAWN = {
        runId: "run-1",
        stepId: "step-a",
        analysisId: "an-1",
        leaseId: "sandboxlease:an-1:run-1-0:1",
        recordTail: RECORD_TAIL,
        resources: { cpu: 1, memoryGb: 1 },
    };
    const REF = { sandboxId: "sbx-1", host: "127.0.0.1", port: 8765, backend: "docker" as const };

    let root: string;
    const ownSpawn = () => ({ ...SPAWN, readMounts: { ownRoot: root, indexRoots: [], siblings: [] } });
    let calls: BackendCall[];
    let spy: ReturnType<typeof spyOn<typeof dockerClient, "createDockerSandboxOps">>;
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "harness-labels-"));
        calls = [];
        spy = spyOn(dockerClient, "createDockerSandboxOps").mockImplementation(() => ({
            ...unusedOps(),
            createSandbox: (session, spec, _identity, hostLabels) => {
                calls.push({ session, spec, hostLabels });
                return okAsync(REF);
            },
        }));
    });
    afterEach(async () => {
        spy.mockRestore();
        await rm(root, { recursive: true, force: true });
    });

    const clientWith = (
        resolveSandboxLabels?: Parameters<typeof createSandboxClient>[0]["resolveSandboxLabels"],
        store?: { backend: "docker" | "k8s"; sessionPvc?: string },
    ) =>
        createSandboxClient({
            env: { backend: store?.backend ?? "docker", namespace: "default" },
            disk: { requestGb: 10, limitGb: 50 },
            image: "sandbox-base:latest",
            resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
            farmSource: { kind: "fixed", location: { farmPath: "/mnt/libs/farms/catalog" } },
            resolveSandboxLabels,
            sessionPvc: store?.sessionPvc,
        });

    test("a client with no hook gives the backend no host labels", async () => {
        (await clientWith().createSandbox(...splitSpawn(ownSpawn()), keyedSandboxIdentity("run-1", "lease#1")))._unsafeUnwrap();
        expect(calls).toHaveLength(1);
        expect(presentAt(calls, 0).hostLabels).toEqual({});
        // The spawn makes the records directory of the lease before the backend mounts it.
        expect((await stat(join(root, RECORD_TAIL))).isDirectory()).toBe(true);
    });

    test("the hook gets the session of the spawn, and its labels reach the backend as the hook gives them", async () => {
        const seen: RunSession[] = [];
        const client = clientWith((session) => {
            seen.push(session);
            return okAsync({ "example.com/tenant": "acme" });
        });

        const [session, spec] = splitSpawn(ownSpawn());
        (await client.createSandbox(session, spec, keyedSandboxIdentity("run-1", "lease#1")))._unsafeUnwrap();

        expect(seen).toEqual([session]);
        expect(presentAt(calls, 0).session).toBe(session);
        expect(presentAt(calls, 0).hostLabels).toEqual({ "example.com/tenant": "acme" });
    });

    test("a refused spawn gives start_refused with the reason and the flag, makes no step tree, and calls no backend", async () => {
        const client = clientWith(() => errAsync({ reason: "no_funds", suspend: true }));

        const refusal = (await client.createSandbox(...splitSpawn(ownSpawn()), keyedSandboxIdentity("run-1", "lease#1")))._unsafeUnwrapErr();

        expect(refusal).toEqual({ type: "start_refused", op: "createSandbox", reason: "no_funds", suspend: true, transient: false });
        expect(calls).toEqual([]);
        await expect(stat(join(root, "runs", "run-1", "step-a"))).rejects.toThrow();
        await expect(stat(join(root, RECORD_TAIL))).rejects.toThrow();
        expect(keepSuspendingRefusal(err(refusal))._unsafeUnwrapErr()).toMatchObject({ type: "start_refused", suspend: true });
    });

    test.each([
        ["alone", { reason: "r", suspend: false, transient: true }, { suspend: false, transient: true, code: "service_unavailable" }],
        ["with a code", { reason: "r", suspend: false, transient: true, code: "labels_down" }, { suspend: false, transient: true, code: "labels_down" }],
        ["beside the suspend flag", { reason: "r", suspend: true, transient: true }, { suspend: true, transient: false }],
        ["beside the credential flag", { reason: "r", suspend: false, credential: true, transient: true }, { suspend: false, transient: false }],
    ])("a refused spawn carries the transient flag %s", async (_name, failure, flags) => {
        const client = clientWith(() => errAsync(failure));

        const refusal = (await client.createSandbox(...splitSpawn(ownSpawn()), keyedSandboxIdentity("run-1", "lease#1")))._unsafeUnwrapErr();

        expect(refusal).toEqual({ type: "start_refused", op: "createSandbox", reason: "r", ...flags });
    });

    test.each([
        ["a docker client", { backend: "docker", sessionPvc: "sessions" }],
        ["a k8s client with no session claim", { backend: "k8s" }],
        ["a k8s client with an empty session claim", { backend: "k8s", sessionPvc: "" }],
    ] as const)("%s refuses a read volume before the hook, the step tree, and the backend", async (_name, store) => {
        const k8sSpy = spyOn(k8sClient, "createK8sSandboxOps").mockImplementation(unusedOps);
        try {
            const seen: RunSession[] = [];
            const client = clientWith((session) => {
                seen.push(session);
                return okAsync({});
            }, store);
            const [session, spec] = splitSpawn(ownSpawn());
            const volume = { volume: { emptyDir: {} }, mounts: [], localFolders: [] };

            const refusal = await client.createSandbox(
                session,
                { ...spec, readMounts: { ...spec.readMounts, volume } },
                keyedSandboxIdentity("run-1", "lease#1"),
            );

            expect(refusal._unsafeUnwrapErr()).toMatchObject({
                type: "container_create_failed",
                cause: { message: "a read volume of the host needs the Kubernetes backend with a session volume" },
            });
            expect(seen).toEqual([]);
            expect(calls).toEqual([]);
            expect(await readdir(root)).toEqual([]);
        } finally {
            k8sSpy.mockRestore();
        }
    });
});

test.each([
    ["no disk limit", undefined],
    ["a disk request above the limit", { requestGb: 60, limitGb: 50 }],
    ["a disk request of zero", { requestGb: 0, limitGb: 50 }],
    ["a disk limit that is no number", { requestGb: 10, limitGb: Number.NaN }],
])("a k8s client with %s is refused at composition", (_name, disk) => {
    const compose = () =>
        createSandboxClient({
            env: { backend: "k8s", namespace: "sandbox" },
            image: "sandbox-base:latest",
            resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
            farmSource: { kind: "fixed", location: { farmPath: "farms/catalog" } },
            disk,
        });

    expect(compose).toThrow("the k8s backend needs a disk limit");
});

describe("createSandboxClient — engine connection threading", () => {
    test("engineSocketPath is threaded to the docker ops, so engine calls dial that socket", async () => {
        const dir = await mkdtemp(join(tmpdir(), "harness-engine-"));
        const socketPath = join(dir, "engine.sock");
        // A stand-in engine on the configured socket that answers the managed-
        // sandbox listing with one sentinel container. If the socket were not
        // threaded, the ops would dial the default engine and never see it.
        const server = createServer((_req, res) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify([{ Labels: { "cortex/sandbox-id": "sentinel-sbx", "cortex/owner-workflow-id": "wf-x" }, Created: 1700 }]));
        });
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));

        try {
            const client = createSandboxClient({
                env: { backend: "docker", namespace: "default" },
                image: "sandbox-base:latest",
                resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
                farmSource: { kind: "fixed", location: { farmPath: "/tmp/inflexa-test-farm" } },
                engineSocketPath: socketPath,
            });

            const managed = await client.listManagedSandboxes();

            expect(managed).toEqual([{ sandboxId: "sentinel-sbx", leaseId: "wf-x", createdAtMs: 1700000 }]);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await rm(dir, { recursive: true, force: true });
        }
    });
});

describe("createSandboxClient — the toolchain and the limits on the client", () => {
    const base = {
        env: { backend: "docker" as const, namespace: "" },
        image: "sandbox-base:latest",
        resourceLimits: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 },
        farmSource: { kind: "fixed", location: { farmPath: "/store/farms/catalog" } } as const,
    };

    test("an absent declaration reads as store on the client", () => {
        expect(createSandboxClient(base).toolchainSource).toBe("store");
    });

    test("the declared image toolchain reaches the client", () => {
        expect(createSandboxClient({ ...base, toolchainSource: "image" }).toolchainSource).toBe("image");
    });

    test("the resource limits of the config reach the client, for the clamp of a lease request", () => {
        expect(createSandboxClient(base).resourceLimits).toEqual({ maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 });
    });
});
