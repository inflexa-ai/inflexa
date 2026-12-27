// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the DNS-1123 subdomain grammar that an ownership label value must obey, whose shape is a pattern
const DNS_SUBDOMAIN = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;

/**
 * K8s `createSandbox` / `teardown` / `isAlive` shape tests against
 * stubbed BatchV1Api / CoreV1Api. Verifies the Job spec carries the
 * required env vars, teardown is idempotent on 404, and isAlive maps
 * pod phase correctly.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { V1Job, V1Pod } from "@kubernetes/client-node";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { errAsync, okAsync } from "neverthrow";

import { createK8sSandboxOps, waitForPodReady, type BatchJobApi, type CorePodApi, type K8sClientConfig } from "../k8s-client.js";
import { waitUntilMachineGone } from "../machine-gone.js";
import { keyedSandboxIdentity } from "../identity.js";
import { PROBE_AFTER_UNAVAILABLE_POLLS } from "../liveness.js";
import type { ConfirmStart, FarmSource, SandboxReadMounts } from "../types.js";
import { splitSpawn, type TestSpawn } from "../__fixtures__/spawn.js";
import { passGate } from "../../lib/hooks.js";
import { presentAt, presentFind } from "../../lib/present.js";

/** The conventional managed layout: workspace roots sit directly under the PVC mountpoint. */
const SESSION_PVC_ROOT = "/sessions";
const RECORD_TAIL = ".sandbox/exec-records/0123456789abcdef";

/** True for 32 bytes as lowercase hex: the shape of a minted exec token. */
function isHexToken(token: string | undefined): boolean {
    return token !== undefined && token.length === 64 && Buffer.from(token, "hex").toString("hex") === token;
}

/** The managed shape: one farm location, PVC-relative, for every analysis. */
const FIXED_FARM: FarmSource = { kind: "fixed", location: { farmPath: "farms/catalog" } };

function stubApis(podSequence: V1Pod[], opts: { create409Times?: number; existingOwner?: string; existingToken?: string; existingIsDeleted?: boolean } = {}) {
    const createdJobs: V1Job[] = [];
    const deletedJobs: string[] = [];
    let podIdx = 0;
    let deletedError: { code: number } | null = null;
    let pending409 = opts.create409Times ?? 0;
    let existingDeleted = false;
    const existingOwner = opts.existingOwner ?? "sandboxlease:an-1:run-1-0:1";

    const batchApi: BatchJobApi = {
        createNamespacedJob: ({ body }: { namespace: string; body: V1Job }) => {
            if (pending409 > 0) {
                pending409--;
                // Mirror `@kubernetes/client-node` `ApiException`: status on `.code`.
                return Promise.reject(Object.assign(new Error("jobs.batch already exists"), { code: 409 }));
            }
            createdJobs.push(body);
            return Promise.resolve({ metadata: { name: body.metadata?.name, uid: "job-uid-1" } });
        },
        deleteNamespacedJob: ({ name }: { namespace: string; name: string }) => {
            // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the double rejects the scripted delete failure in the exact shape the client carries, and the test matches on it.
            if (deletedError) return Promise.reject(deletedError);
            existingDeleted = true;
            deletedJobs.push(name);
            return Promise.resolve();
        },
        listNamespacedJob: (_args: { namespace: string; labelSelector?: string }) => Promise.resolve({ items: createdJobs }),
        readNamespacedJob: ({ name }: { namespace: string; name: string }) => {
            if (existingDeleted) {
                return Promise.reject(Object.assign(new Error("not found"), { code: 404 }));
            }
            const env = opts.existingToken === undefined ? [] : [{ name: "SANDBOX_EXEC_TOKEN", value: opts.existingToken }];
            return Promise.resolve({
                metadata: {
                    name,
                    uid: "job-uid-existing",
                    annotations: { "cortex/owner-workflow-id": existingOwner },
                    deletionTimestamp: opts.existingIsDeleted ? new Date(0) : undefined,
                },
                spec: { template: { spec: { containers: [{ name: "sandbox", env }] } } },
            });
        },
    };

    const coreApi: CorePodApi = {
        listNamespacedPod: (_args: { namespace: string; labelSelector?: string }) => {
            const pod = podSequence[Math.min(podIdx, podSequence.length - 1)];
            podIdx++;
            return Promise.resolve({ items: pod ? [pod] : [] });
        },
    };

    return {
        batchApi,
        coreApi,
        createdJobs,
        deletedJobs,
        podReads: () => podIdx,
        setDeleteError: (err: { code: number } | null) => {
            deletedError = err;
        },
    };
}

const DEFAULT_SPAWN: TestSpawn = {
    runId: "run-1",
    stepId: "step-a",
    analysisId: "an-1",
    leaseId: "sandboxlease:an-1:run-1-0:1",
    recordTail: RECORD_TAIL,
    resources: { cpu: 2, memoryGb: 4 },
};

/** Makes the stubbed APIs and the ops, creates the sandbox from the given spawn, and hands back everything a test asserts on. The result stays wrapped, so an error-result test reads it directly. */
async function spawnSandbox(
    pods: V1Pod[],
    overrides: {
        stubApis?: Parameters<typeof stubApis>[1];
        ops?: Partial<K8sClientConfig>;
        spawn?: Partial<TestSpawn>;
    } = {},
) {
    const stub = stubApis(pods, overrides.stubApis);
    const ops = createK8sSandboxOps({
        image: "sandbox-base:latest",
        namespace: "sandbox",
        farmSource: FIXED_FARM,
        disk: { requestGb: 10, limitGb: 50 },
        sessionPvcRoot: SESSION_PVC_ROOT,
        sessionPvc: "cortex-sessions",
        batchApi: stub.batchApi,
        coreApi: stub.coreApi,
        ...overrides.ops,
    });
    const spawn = { ...DEFAULT_SPAWN, ...overrides.spawn };
    const result = await ops.createSandbox(...splitSpawn(spawn), keyedSandboxIdentity(spawn.runId, "lease#1"), {});
    return { stub, ops, result };
}

describe("the disk of a sandbox", () => {
    const running: V1Pod = { status: { phase: "Running", podIP: "10.0.0.1", conditions: [{ type: "Ready", status: "True" }] }, metadata: { name: "p" } };

    test("has the limit of the config, and the node reserves the request", async () => {
        const { stub } = await spawnSandbox([running], { ops: { disk: { requestGb: 12, limitGb: 70 } } });

        const { resources } = presentAt(presentAt(stub.createdJobs, 0).spec?.template.spec?.containers ?? [], 0);
        expect(resources?.limits?.["ephemeral-storage"]).toBe("70Gi");
        expect(resources?.requests?.["ephemeral-storage"]).toBe("12Gi");
    });

    test("the ended pod stays until the exec can read its cause", async () => {
        const { stub } = await spawnSandbox([running]);
        const slowestProbeSeconds = PROBE_AFTER_UNAVAILABLE_POLLS * (10 + 10);

        expect(presentAt(stub.createdJobs, 0).spec?.ttlSecondsAfterFinished).toBeGreaterThan(2 * slowestProbeSeconds);
    });
});

describe("k8s createSandbox", () => {
    test("creates a Job with no egress target", async () => {
        const { stub, result } = await spawnSandbox(
            [
                {
                    status: { phase: "Running", podIP: "10.0.0.1" },
                    metadata: { name: "sbx-x-abc" },
                },
            ],
            { ops: { libStorePvc: "cortex-libs" } },
        );

        const ref = result._unsafeUnwrap();

        expect(ref.backend).toBe("k8s");
        expect(ref.host).toBe("10.0.0.1");
        expect(ref.port).toBe(8765);

        expect(stub.createdJobs).toHaveLength(1);
        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        const container = podSpec.containers[0];
        if (container === undefined) throw new Error("the job pod holds no container");
        const env = container.env ?? [];
        const envMap = Object.fromEntries(env.map((e) => [e.name, e.value]));
        // The pod never dials out, thus it gets no address to dial.
        expect(envMap.SANDBOX_TRANSPORT).toBeUndefined();
        expect(envMap.CORTEX_BASE_URL).toBeUndefined();
        expect(envMap.PROVENANCE_WATCH_DIRS).toBe("/an-1");
        expect(envMap.R_LIBS_SITE).toContain("/mnt/libs/current/r/");
        // The thread pools default to one thread, and the worker counts follow
        // the cpu request. The agent raises a pool per command.
        expect(envMap.OMP_NUM_THREADS).toBe("1");
        expect(envMap.OPENBLAS_NUM_THREADS).toBe("1");
        expect(envMap.BIOCPARALLEL_WORKER_NUMBER).toBe("2");
        expect(envMap.MC_CORES).toBeUndefined();

        expect(container.workingDir).toBe("/an-1/runs/run-1/step-a/work");

        expect(container.resources?.requests?.cpu).toBe("2");
        expect(container.resources?.requests?.memory).toBe("4Gi");
        expect(container.resources?.limits?.cpu).toBe("2");
        expect(container.resources?.limits?.memory).toBe("4Gi");

        const volumes = podSpec.volumes;
        if (volumes === undefined) throw new Error("volumes is absent");
        const sessionVolume = volumes.find((v) => v.name === "session");
        expect(sessionVolume?.persistentVolumeClaim?.claimName).toBe("cortex-sessions");
        expect(podSpec.volumes?.map((v) => v.name)).toEqual(["session", "libs"]);

        const mounts = container.volumeMounts;
        if (mounts === undefined) throw new Error("mounts is absent");
        const ro = presentFind(mounts, (m) => m.name === "session" && m.mountPath === "/an-1");
        expect(ro.subPath).toBe("an-1");
        expect(ro.readOnly).toBe(true);

        const rw = presentFind(mounts, (m) => m.name === "session" && m.mountPath === "/an-1/runs/run-1/step-a/work");
        expect(rw.subPath).toBe("an-1/runs/run-1/step-a/work");
        expect(rw.readOnly).toBe(false);

        const libs = presentFind(mounts, (m) => m.name === "libs");
        expect(libs.mountPath).toBe("/mnt/libs");
        expect(libs.readOnly).toBe(true);

        // The exec records of the lease mount read-write through the session claim.
        const records = presentFind(mounts, (m) => m.mountPath === "/mnt/exec-records");
        expect(records.name).toBe("session");
        expect(records.subPath).toBe(`an-1/${RECORD_TAIL}`);
        expect(records.readOnly).toBe(false);
        expect(envMap.EXEC_RECORD_DIR).toBe("/mnt/exec-records");
    });

    test("session subPaths follow the own root of the spawn, not the analysis id", async () => {
        const { stub, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.9" }, metadata: { name: "sbx-nested" } }], {
            spawn: {
                resources: { cpu: 1, memoryGb: 1 },
                // An embedder whose roots are NOT `{pvcRoot}/{analysisId}`. The pod must mount the
                // directory the harness pre-creates under this root, not a same-named sibling of it.
                readMounts: { ownRoot: `${SESSION_PVC_ROOT}/tenants/acme/an-1`, indexRoots: [], siblings: [] },
            },
        });

        result._unsafeUnwrap();

        const container = presentAt(stub.createdJobs, 0).spec?.template.spec?.containers[0];
        if (container === undefined) throw new Error("container is absent");
        const mounts = container.volumeMounts;
        if (mounts === undefined) throw new Error("mounts is absent");

        // Container-side paths are unchanged — the sandbox contract does not know where the tree lives.
        expect(container.workingDir).toBe("/an-1/runs/run-1/step-a/work");
        expect(presentFind(mounts, (m) => m.name === "session" && m.mountPath === "/an-1").subPath).toBe("tenants/acme/an-1");
        expect(presentFind(mounts, (m) => m.name === "session" && m.mountPath === "/an-1/runs/run-1/step-a/work").subPath).toBe(
            "tenants/acme/an-1/runs/run-1/step-a/work",
        );
        expect(presentFind(mounts, (m) => m.mountPath === "/mnt/exec-records").subPath).toBe(`tenants/acme/an-1/${RECORD_TAIL}`);
    });

    test("mounts a declared write tail in place of the step directory", async () => {
        const { stub, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.7" }, metadata: { name: "sbx-tail" } }], {
            spawn: {
                runId: "tail-run",
                stepId: "tail",
                leaseId: "sandboxlease:an-1:tail:1",
                writableTail: "report-sessions/thread-1/derived",
                resources: { cpu: 1, memoryGb: 1 },
            },
        });

        result._unsafeUnwrap();

        const container = presentAt(stub.createdJobs, 0).spec?.template.spec?.containers[0];
        if (container === undefined) throw new Error("container is absent");
        const allMounts = container.volumeMounts;
        if (allMounts === undefined) throw new Error("volumeMounts is absent");
        const mounts = allMounts.filter((m) => m.name === "session");

        expect(container.workingDir).toBe("/an-1/report-sessions/thread-1/derived");
        // The tree stays read-only, and the one read-write mount covers the declared tail alone.
        expect(presentFind(mounts, (m) => m.mountPath === "/an-1").readOnly).toBe(true);
        const rw = presentFind(mounts, (m) => m.mountPath === "/an-1/report-sessions/thread-1/derived");
        expect(rw.subPath).toBe("an-1/report-sessions/thread-1/derived");
        expect(rw.readOnly).toBe(false);
        // No step directory of the coordinates reaches a mount.
        expect(mounts.some((m) => m.mountPath.includes("runs/tail-run"))).toBe(false);
        // The tree, the tail, and the exec records.
        expect(mounts).toHaveLength(3);
    });

    test("a workspace root outside sessionPvcRoot is a loud failure, not a silently wrong mount", async () => {
        // The throw escapes as a rejection rather than an `err` — `createSandbox` runs inside a
        // DBOS workflow body, where only a throw records the step as durably failed.
        const attempt = () =>
            spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.9" }, metadata: { name: "sbx-escape" } }], {
                spawn: { resources: { cpu: 1, memoryGb: 1 }, readMounts: { ownRoot: "/elsewhere/an-1", indexRoots: [], siblings: [] } },
            });
        await expect(attempt()).rejects.toThrow("k8s sandbox: the workspace root of an-1 does not live under sessionPvcRoot (/sessions)");
    });

    test("readOnly omits the rw step volumeMount and pins workingDir to the RO tree", async () => {
        const { stub, result } = await spawnSandbox(
            [
                {
                    status: { phase: "Running", podIP: "10.0.0.2" },
                    metadata: { name: "sbx-eph" },
                },
            ],
            {
                ops: { libStorePvc: "cortex-libs" },
                spawn: {
                    runId: "ephemeral",
                    stepId: "ephemeral",
                    leaseId: "ephemeral:x",
                    readOnly: true,
                },
            },
        );

        result._unsafeUnwrap();

        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        const container = podSpec.containers[0];
        if (container === undefined) throw new Error("the job pod holds no container");
        expect(container.workingDir).toBe("/an-1");

        const jobMounts = container.volumeMounts;
        if (jobMounts === undefined) throw new Error("volumeMounts is absent");
        const sessionMounts = jobMounts.filter((m) => m.name === "session");
        expect(sessionMounts).toHaveLength(2);
        expect(presentAt(sessionMounts, 0).readOnly).toBe(true);
        expect(presentAt(sessionMounts, 0).mountPath).toBe("/an-1");
        // The exec records are the one writable session mount.
        expect(sessionMounts.filter((m) => m.readOnly === false).map((m) => m.mountPath)).toEqual(["/mnt/exec-records"]);
    });

    test("node selector, tolerations, and runtimeClass thread onto the pod spec", async () => {
        const { stub, result } = await spawnSandbox(
            [
                {
                    status: { phase: "Running", podIP: "10.0.0.3" },
                    metadata: { name: "sbx-z" },
                },
            ],
            {
                ops: {
                    nodeSelector: { "platform.io/role": "agent-node" },
                    tolerations: [
                        {
                            key: "platform.io/agent-only",
                            operator: "Exists",
                            effect: "NoSchedule",
                        },
                    ],
                    runtimeClassName: "gvisor",
                },
            },
        );

        result._unsafeUnwrap();

        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        expect(podSpec.nodeSelector).toEqual({ "platform.io/role": "agent-node" });
        expect(podSpec.tolerations).toEqual([
            {
                key: "platform.io/agent-only",
                operator: "Exists",
                effect: "NoSchedule",
            },
        ]);
        expect(podSpec.runtimeClassName).toBe("gvisor");
    });

    test("the pod template tells Karpenter not to disrupt the node of a sandbox", async () => {
        const { stub, result } = await spawnSandbox([
            {
                status: { phase: "Running", podIP: "10.0.0.5" },
                metadata: { name: "sbx-k" },
            },
        ]);

        result._unsafeUnwrap();

        expect(presentAt(stub.createdJobs, 0).spec?.template.metadata?.annotations).toEqual({ "karpenter.sh/do-not-disrupt": "true" });
    });

    test("scheduling fields absent when config omits them", async () => {
        const { stub, result } = await spawnSandbox([
            {
                status: { phase: "Running", podIP: "10.0.0.4" },
                metadata: { name: "sbx-w" },
            },
        ]);

        result._unsafeUnwrap();

        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        expect(podSpec.nodeSelector).toBeUndefined();
        expect(podSpec.tolerations).toBeUndefined();
        expect(podSpec.runtimeClassName).toBeUndefined();
    });

    test("lib/ref PVCs unset → no store mounts and no lib-store env", async () => {
        const { stub, result } = await spawnSandbox([
            {
                status: { phase: "Running", podIP: "10.0.0.2" },
                metadata: { name: "sbx-y" },
            },
        ]);

        result._unsafeUnwrap();

        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        expect(podSpec.volumes?.map((v) => v.name)).toEqual(["session"]);
        const container = podSpec.containers[0];
        if (container === undefined) throw new Error("the job pod holds no container");
        const mounts = container.volumeMounts;
        if (mounts === undefined) throw new Error("mounts is absent");
        // The exec records ride the session claim; no store mount exists.
        expect(mounts.filter((m) => m.mountPath.startsWith("/mnt")).map((m) => m.mountPath)).toEqual(["/mnt/exec-records"]);
        const env = container.env ?? [];
        const envMap = Object.fromEntries(env.map((e) => [e.name, e.value]));
        expect(envMap.R_LIBS_SITE).toBeUndefined();
        expect(envMap.PROVENANCE_WATCH_DIRS).toBe("/an-1");
    });
});

describe("k8s createSandbox — the sources and the sibling analyses", () => {
    const RUNNING: V1Pod[] = [{ status: { phase: "Running", podIP: "10.0.0.5" }, metadata: { name: "sbx-project" } }];
    const OWN_ROOT = `${SESSION_PVC_ROOT}/an-1`;
    const SOURCE = { indexRootId: "src-1", hostPath: `${SESSION_PVC_ROOT}/sources/src-1` };
    const SIBLING = { analysisId: "an-2", hostPath: `${SESSION_PVC_ROOT}/an-2`, hasPrivateDir: true };

    async function podSpecOf(readMounts: SandboxReadMounts) {
        const { stub, result } = await spawnSandbox(RUNNING, { spawn: { readMounts } });
        result._unsafeUnwrap();
        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        const { volumeMounts, env } = presentAt(podSpec.containers, 0);
        return { volumes: podSpec.volumes ?? [], mounts: volumeMounts ?? [], env: env ?? [] };
    }

    test("a source and a sibling mount read-only through the session claim, and an empty read-only volume covers the .sandbox of the sibling", async () => {
        const { volumes, mounts } = await podSpecOf({ ownRoot: OWN_ROOT, indexRoots: [SOURCE], siblings: [SIBLING] });

        expect(presentFind(mounts, (m) => m.mountPath === "/project/src-1")).toEqual({
            name: "session",
            mountPath: "/project/src-1",
            subPath: "sources/src-1",
            readOnly: true,
        });
        expect(presentFind(mounts, (m) => m.mountPath === "/an-2")).toEqual({ name: "session", mountPath: "/an-2", subPath: "an-2", readOnly: true });
        expect(presentFind(mounts, (m) => m.mountPath === "/an-2/.sandbox")).toEqual({ name: "shadow", mountPath: "/an-2/.sandbox", readOnly: true });
        expect(presentFind(volumes, (v) => v.name === "shadow").emptyDir).toEqual({ sizeLimit: "1Ki" });
        // The session claim takes a write only inside the own tree and at the exec records of the lease.
        expect(mounts.filter((m) => m.name === "session" && m.readOnly === false).map((m) => ({ mountPath: m.mountPath, subPath: m.subPath }))).toEqual([
            { mountPath: "/an-1/runs/run-1/step-a/work", subPath: "an-1/runs/run-1/step-a/work" },
            { mountPath: "/mnt/exec-records", subPath: `an-1/${RECORD_TAIL}` },
        ]);
    });

    test("a source outside sessionPvcRoot fails the creation, and the failure names the source", async () => {
        const attempt = () =>
            spawnSandbox(RUNNING, {
                spawn: { readMounts: { ownRoot: OWN_ROOT, indexRoots: [{ indexRootId: "src-1", hostPath: "/elsewhere/src-1" }], siblings: [] } },
            });
        await expect(attempt()).rejects.toThrow("k8s sandbox: the index root src-1 does not live under sessionPvcRoot (/sessions)");
    });

    test("a sibling with no .sandbox mounts read-only with no shadow, because its read-only tree has no mountpoint for one", async () => {
        const { volumes, mounts } = await podSpecOf({
            ownRoot: OWN_ROOT,
            indexRoots: [],
            siblings: [{ analysisId: "an-3", hostPath: `${SESSION_PVC_ROOT}/an-3`, hasPrivateDir: false }],
        });

        expect(presentFind(mounts, (m) => m.mountPath === "/an-3")).toEqual({ name: "session", mountPath: "/an-3", subPath: "an-3", readOnly: true });
        expect(mounts.some((m) => m.name === "shadow")).toBe(false);
        expect(volumes.map((v) => v.name)).toEqual(["session"]);
    });

    test("a read volume of the host lies over the own tree, and under the local folders and the writable folder", async () => {
        const csi = { driver: "files.example.com", readOnly: true, volumeAttributes: { mount: "m-1" } };
        const { volumes, mounts, env } = await podSpecOf({
            ownRoot: OWN_ROOT,
            indexRoots: [],
            siblings: [],
            volume: {
                volume: { csi },
                mounts: [
                    { mountPath: "/an-1/runs", subPath: "runs" },
                    { mountPath: "/project/ir-1", subPath: "project/ir-1" },
                ],
                localFolders: ["runs/run-1/step-0"],
            },
        });

        expect(presentFind(env, (each) => each.name === "PROVENANCE_WATCH_DIRS").value).toBe("/an-1,/project");
        expect(volumes).toEqual([
            { name: "session", persistentVolumeClaim: { claimName: "cortex-sessions" } },
            { csi, name: "read" },
        ]);
        expect(mounts).toEqual([
            { name: "session", mountPath: "/an-1", subPath: "an-1", readOnly: true },
            { name: "read", mountPath: "/an-1/runs", subPath: "runs", readOnly: true },
            { name: "read", mountPath: "/project/ir-1", subPath: "project/ir-1", readOnly: true },
            { name: "session", mountPath: "/an-1/runs/run-1/step-0", subPath: "an-1/runs/run-1/step-0", readOnly: true },
            { name: "session", mountPath: "/an-1/runs/run-1/step-a/work", subPath: "an-1/runs/run-1/step-a/work", readOnly: false },
            { name: "session", mountPath: "/mnt/exec-records", subPath: `an-1/${RECORD_TAIL}`, readOnly: false },
        ]);
    });

    test("a spawn with no sibling gets no shadow volume", async () => {
        const { volumes, mounts } = await podSpecOf({ ownRoot: OWN_ROOT, indexRoots: [SOURCE], siblings: [] });

        expect(volumes.map((v) => v.name)).toEqual(["session"]);
        expect(mounts.some((m) => m.name === "shadow")).toBe(false);
    });
});

describe("k8s host-side lock gate (libStorePvcRoot)", () => {
    // With the root set, the backend proves the `inflexa.lock` of the farm
    // itself — the spec scenario "A host-readable volume root restores the
    // backend gate". The degrade mirrors Docker: the store mounts drop, and
    // the Job is still made.
    async function createWithRoot(root: string) {
        const stub = stubApis([{ status: { phase: "Running", podIP: "10.0.0.9" }, metadata: { name: "sbx-x-abc" } }]);
        const ops = createK8sSandboxOps({
            image: "sandbox-base:latest",
            namespace: "sandbox",
            farmSource: FIXED_FARM,
            disk: { requestGb: 10, limitGb: 50 },
            sessionPvcRoot: SESSION_PVC_ROOT,
            sessionPvc: "cortex-sessions",
            libStorePvc: "cortex-libs",
            libStorePvcRoot: root,
            batchApi: stub.batchApi,
            coreApi: stub.coreApi,
        });
        (
            await ops.createSandbox(
                ...splitSpawn({
                    runId: "run-1",
                    stepId: "step-a",
                    analysisId: "an-1",
                    leaseId: "sandboxlease:an-1:run-1-0:1",
                    recordTail: RECORD_TAIL,
                    resources: { cpu: 2, memoryGb: 4 },
                }),
                keyedSandboxIdentity("run-1", "lease#1"),
                {},
            )
        )._unsafeUnwrap();
        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        return podSpec;
    }

    test("a farm with no usable lock drops the store mounts, and the Job is still made", async () => {
        const root = mkdtempSync(join(tmpdir(), "k8s-libs-root-"));
        try {
            const podSpec = await createWithRoot(root);

            expect(podSpec.volumes?.map((v) => v.name)).toEqual(["session"]);
            const env = Object.fromEntries((presentAt(podSpec.containers, 0).env ?? []).map((e) => [e.name, e.value]));
            expect(env.R_LIBS_SITE).toBeUndefined();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("a required package store refuses a farm with no lock, and no Job is made", async () => {
        const root = mkdtempSync(join(tmpdir(), "k8s-libs-root-"));
        try {
            const { stub, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.9" }, metadata: { name: "sbx-x-abc" } }], {
                ops: {
                    libStorePvc: "cortex-libs",
                    libStorePvcRoot: root,
                    packageStore: "required",
                },
            });

            expect(result.isErr()).toBe(true);
            if (result.isErr()) {
                expect(result.error.type).toBe("farm_unusable");
                if (result.error.type === "farm_unusable") {
                    expect(result.error.analysisId).toBe("an-1");
                    // The farm path stays PVC-relative; the lock path is the joined one.
                    expect(result.error.farmPath).toBe("farms/catalog");
                    expect(result.error.lockPath).toBe(join(root, "farms", "catalog", "inflexa.lock"));
                    expect(result.error.lockError).toBe("lock_unreadable");
                }
            }
            expect(stub.createdJobs).toHaveLength(0);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("a parsable lock keeps the gate open, and the mounts land", async () => {
        const root = mkdtempSync(join(tmpdir(), "k8s-libs-root-"));
        try {
            mkdirSync(join(root, "farms", "catalog"), { recursive: true });
            writeFileSync(join(root, "farms", "catalog", "inflexa.lock"), JSON.stringify({ schema: 1, arch: "amd64", packages: [], languages: {} }));

            const podSpec = await createWithRoot(root);

            expect(podSpec.volumes?.map((v) => v.name)).toEqual(["session", "libs"]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("k8s createSandbox failure cleanup", () => {
    test("deletes the Job when the pod fails to come up", async () => {
        // Pod phase Failed → waitForPodReady throws immediately.
        const { stub, result } = await spawnSandbox([{ status: { phase: "Failed" }, metadata: { name: "p" } }]);
        expect(result.isErr()).toBe(true);
        const created = presentAt(stub.createdJobs, 0).metadata?.name;
        if (created === undefined) throw new Error("created is absent");
        expect(stub.deletedJobs).toEqual([created]);
    });

    test("a host that refuses the start ends it with its reason, and the machine is gone", async () => {
        const { stub, result } = await spawnSandbox([{ status: { phase: "Pending" }, metadata: { name: "p" } }], {
            spawn: { confirmStart: () => passGate("confirmStart", errAsync({ reason: "the drive Lab A cannot be read", suspend: false })) },
        });

        expect(result._unsafeUnwrapErr()).toEqual({
            type: "start_refused",
            op: "k8s.waitForPodReady",
            reason: "the drive Lab A cannot be read",
            suspend: false,
            transient: false,
            code: undefined,
        });
        expect(stub.deletedJobs).toEqual([presentAt(stub.createdJobs, 0).metadata?.name ?? "no name"]);
    });

    test("a machine that runs starts, also when the host would refuse it now", async () => {
        const { result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.1" }, metadata: { name: "p" } }], {
            spawn: { confirmStart: () => passGate("confirmStart", errAsync({ reason: "too late", suspend: false })) },
        });

        expect(result._unsafeUnwrap().host).toBe("10.0.0.1");
    });
});

describe("k8s createSandbox adoption (recovery re-run)", () => {
    test("adopts a live Job on 409 instead of leaking a second machine", async () => {
        // createNamespacedJob 409s once (the machine already exists from the
        // pre-crash attempt); its pod is Running → adopt as-is.
        const { stub, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.7" }, metadata: { name: "p" } }], {
            stubApis: { create409Times: 1 },
        });

        const ref = result._unsafeUnwrap();

        expect(ref.host).toBe("10.0.0.7");
        // No Job created (the sole attempt 409'd) and the live pod was not deleted.
        expect(stub.createdJobs).toHaveLength(0);
        expect(stub.deletedJobs).toEqual([]);
    });

    test("does not adopt a Job that is on its way out, thus a start after an outage gets its own machine", async () => {
        const { stub, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.8" }, metadata: { name: "p" } }], {
            stubApis: { create409Times: 1, existingIsDeleted: true },
        });

        expect(result._unsafeUnwrap().host).toBe("10.0.0.8");
        // The pod of the deleted Job is not asked: the one answer is about the new machine.
        expect(stub.podReads()).toBe(1);
        expect(stub.createdJobs).toHaveLength(1);
    });

    test("on 409 with a terminal prior pod, deletes and recreates fresh", async () => {
        // Pod #1 (terminal check) Failed → dead prior attempt; pod #2 (ready wait)
        // Running → the recreated machine.
        const { stub, result } = await spawnSandbox(
            [
                { status: { phase: "Failed" }, metadata: { name: "p" } },
                { status: { phase: "Running", podIP: "10.0.0.8" }, metadata: { name: "p" } },
            ],
            { stubApis: { create409Times: 1 } },
        );

        const ref = result._unsafeUnwrap();

        expect(ref.host).toBe("10.0.0.8");
        expect(stub.deletedJobs).toHaveLength(1); // dead prior Job removed
        expect(stub.createdJobs).toHaveLength(1); // recreated after the name freed
    });

    test("refuses to adopt a name collision owned by a different workflow", async () => {
        // 409, but the existing Job belongs to a *different* step — never adopt or
        // delete it.
        const { stub, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.9" }, metadata: { name: "p" } }], {
            stubApis: { create409Times: 1, existingOwner: "some-other-wf-3" },
        });
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
            expect(result.error.type).toBe("name_conflict");
        }
        expect(stub.deletedJobs).toEqual([]); // sibling's Job untouched
    });
});

describe("k8s createSandbox — the exec token", () => {
    const RUNNING: V1Pod[] = [{ status: { phase: "Running", podIP: "10.0.0.1" }, metadata: { name: "p" } }];
    const tokenOf = (job: V1Job | undefined): string | undefined =>
        job?.spec?.template.spec?.containers[0]?.env?.find((e) => e.name === "SANDBOX_EXEC_TOKEN")?.value;

    test("the pod env carries a new random token, the ref carries the same, and the extra env cannot set it", async () => {
        const { stub, result } = await spawnSandbox(RUNNING, { spawn: { extraEnv: { SANDBOX_EXEC_TOKEN: "chosen" } } });
        const ref = result._unsafeUnwrap();

        expect(isHexToken(ref.execToken)).toBe(true);
        expect(tokenOf(stub.createdJobs[0])).toBe(ref.execToken);
    });

    test("an adopted live Job keeps the token of its pod", async () => {
        const standingToken = "c".repeat(64);
        const { result } = await spawnSandbox(RUNNING, { stubApis: { create409Times: 1, existingToken: standingToken } });

        expect(result._unsafeUnwrap().execToken).toBe(standingToken);
    });
});

describe("k8s job ownership labels", () => {
    test("stamps owner-workflow-id, run-id, and step-id labels for the reconciler", async () => {
        const { stub, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.1" }, metadata: { name: "p" } }]);

        result._unsafeUnwrap();

        const meta = presentAt(stub.createdJobs, 0).metadata;
        if (meta === undefined) throw new Error("meta is absent");
        const labels = meta.labels;
        if (labels === undefined) throw new Error("labels is absent");
        const annotations = meta.annotations;
        if (annotations === undefined) throw new Error("annotations is absent");
        expect(labels["app.kubernetes.io/managed-by"]).toBe("cortex");
        expect(annotations["cortex/owner-workflow-id"]).toBe("sandboxlease:an-1:run-1-0:1");
        expect(labels["cortex/run-id"]).toBe("run-1");
        expect(labels["cortex/step-id"]).toBe("step-a");
    });

    test("an owner id that no label could hold round-trips through listManagedSandboxes", async () => {
        // The production data-profile id: `dataprofile:{analysisUUID}:{nonceUUID}`,
        // 85 bytes with colons — over the 63-byte label cap and outside the label
        // charset twice over. It is a real DBOS workflow id, so what comes back out
        // has to be usable as a `getWorkflowStatus` key, byte for byte.
        const leaseId = "sandboxlease:01a01372-a1bd-73d6-8dd2-9dc7cb84aa2e:dataprofile:0f3c1d2e-4b5a-6c7d-8e9f-a0b1c2d3e4f5:1";
        expect(leaseId.length).toBeGreaterThan(63);

        const { stub, ops, result } = await spawnSandbox([{ status: { phase: "Running", podIP: "10.0.0.1" }, metadata: { name: "p" } }], {
            spawn: { runId: "data-profile", stepId: "profile", leaseId },
        });

        result._unsafeUnwrap();

        const managed = (await ops.listManagedSandboxes())._unsafeUnwrap();
        expect(presentAt(managed, 0).leaseId).toBe(leaseId);

        // The id lives in the annotation precisely because no label could hold it:
        // every label value on the Job still has to be admissible or the API server
        // rejects the whole thing.
        const ownerJob = presentAt(stub.createdJobs, 0);
        const ownerLabels = ownerJob.metadata?.labels;
        if (ownerLabels === undefined) throw new Error("labels is absent");
        for (const value of Object.values(ownerLabels)) {
            expect(DNS_SUBDOMAIN.test(value)).toBe(true);
            expect(value.length).toBeLessThanOrEqual(63);
        }
    });

    test("a Job recording no owner reports none rather than guessing", async () => {
        const stub = stubApis([{ status: { phase: "Running", podIP: "10.0.0.1" }, metadata: { name: "p" } }]);
        const job: V1Job = {
            metadata: {
                name: "sbx-ownerless",
                labels: { "cortex/sandbox-id": "sbx-ownerless" },
                creationTimestamp: new Date(1_700_000_000_000),
            },
        };
        stub.createdJobs.push(job);

        const ops = createK8sSandboxOps({
            image: "sandbox-base:latest",
            namespace: "sandbox",
            farmSource: FIXED_FARM,
            disk: { requestGb: 10, limitGb: 50 },
            sessionPvcRoot: SESSION_PVC_ROOT,
            sessionPvc: "cortex-sessions",
            batchApi: stub.batchApi,
            coreApi: stub.coreApi,
        });

        const managed = (await ops.listManagedSandboxes())._unsafeUnwrap();
        expect(managed).toEqual([{ sandboxId: "sbx-ownerless", leaseId: null, createdAtMs: 1_700_000_000_000 }]);
    });
});

describe("k8s label set", () => {
    const READY_POD = [
        {
            status: { phase: "Running" as const, podIP: "10.0.0.1" },
            metadata: { name: "sbx-x-abc" },
        },
    ];

    function opsWith(stub: ReturnType<typeof stubApis>) {
        return createK8sSandboxOps({
            image: "sandbox-base:latest",
            namespace: "sandbox",
            farmSource: FIXED_FARM,
            disk: { requestGb: 10, limitGb: 50 },
            sessionPvcRoot: SESSION_PVC_ROOT,
            sessionPvc: "cortex-sessions",
            batchApi: stub.batchApi,
            coreApi: stub.coreApi,
        });
    }

    const SPAWN = {
        runId: "run-1",
        stepId: "step-a",
        analysisId: "an-1",
        leaseId: "sandboxlease:an-1:run-1-0:1",
        recordTail: RECORD_TAIL,
        resources: { cpu: 2, memoryGb: 4 },
    };

    test("the Job metadata and the pod template each carry the six harness labels from the session", async () => {
        const stub = stubApis(READY_POD);
        const identity = keyedSandboxIdentity("run-1", "lease#1");
        (await opsWith(stub).createSandbox(...splitSpawn(SPAWN), identity, {}))._unsafeUnwrap();

        const job = presentAt(stub.createdJobs, 0);
        const expected = {
            "app.kubernetes.io/managed-by": "cortex",
            role: "sandbox",
            "cortex/sandbox-id": identity.sandboxId,
            "cortex/analysis-id": "an-1",
            "cortex/run-id": "run-1",
            "cortex/step-id": "step-a",
        };
        expect(job.metadata?.labels).toEqual(expected);
        expect(job.spec?.template.metadata?.labels).toEqual(expected);
        const annotations = job.metadata?.annotations;
        if (annotations === undefined) throw new Error("annotations is absent");
        expect(annotations["cortex/owner-workflow-id"]).toBe("sandboxlease:an-1:run-1-0:1");
    });

    test("the host labels merge under the harness labels, thus a harness key wins a clash", async () => {
        const stub = stubApis(READY_POD);
        (
            await opsWith(stub).createSandbox(...splitSpawn(SPAWN), keyedSandboxIdentity("run-1", "lease#1"), {
                "cortex/run-id": "other",
                "example.com/tenant": "acme",
            })
        )._unsafeUnwrap();

        const mergedJob = presentAt(stub.createdJobs, 0);
        const jobLabels = mergedJob.metadata?.labels;
        const templateLabels = mergedJob.spec?.template.metadata?.labels;
        if (jobLabels === undefined || templateLabels === undefined) throw new Error("labels is absent");
        for (const labels of [jobLabels, templateLabels]) {
            expect(labels["cortex/run-id"]).toBe("run-1");
            expect(labels["example.com/tenant"]).toBe("acme");
        }
    });

    test("a host value reaches the Job with no change, also a value that the API server can refuse", async () => {
        // The API server is the authority on a label value: the harness changes
        // no host value, because a host reconciler uses it as a lookup key.
        const stub = stubApis(READY_POD);
        (
            await opsWith(stub).createSandbox(...splitSpawn(SPAWN), keyedSandboxIdentity("run-1", "lease#1"), { "example.com/user": "user@example.com" })
        )._unsafeUnwrap();

        const hostJob = presentAt(stub.createdJobs, 0);
        expect(hostJob.metadata?.labels?.["example.com/user"]).toBe("user@example.com");
        expect(hostJob.spec?.template.metadata?.labels?.["example.com/user"]).toBe("user@example.com");
    });

    test("a literal spawn path stamps its literal run id and step id", async () => {
        const stub = stubApis(READY_POD);
        (
            await opsWith(stub).createSandbox(
                ...splitSpawn({
                    runId: "data-profile",
                    stepId: "profile",
                    analysisId: "an-1",
                    leaseId: "dataprofile:an-1:n",
                    recordTail: RECORD_TAIL,
                    resources: { cpu: 1, memoryGb: 1 },
                }),
                keyedSandboxIdentity("data-profile", "lease#1"),
                {},
            )
        )._unsafeUnwrap();

        const labels = presentAt(stub.createdJobs, 0).spec?.template.metadata?.labels;
        if (labels === undefined) throw new Error("labels is absent");
        expect(labels["cortex/run-id"]).toBe("data-profile");
        expect(labels["cortex/step-id"]).toBe("profile");
    });
});

describe("k8s teardown", () => {
    test("404 on delete is idempotent success", async () => {
        const stub = stubApis([]);
        stub.setDeleteError({ code: 404 });
        const ops = createK8sSandboxOps({
            image: "sandbox-base:latest",
            namespace: "sandbox",
            farmSource: FIXED_FARM,
            disk: { requestGb: 10, limitGb: 50 },
            sessionPvcRoot: SESSION_PVC_ROOT,
            batchApi: stub.batchApi,
            coreApi: stub.coreApi,
        });
        const result = await ops.teardown({
            sandboxId: "sbx-missing",
            host: "h",
            port: 1,
            backend: "k8s",
        });
        expect(result.isOk()).toBe(true);
    });

    test("non-404 errors propagate", async () => {
        const stub = stubApis([]);
        stub.setDeleteError({ code: 500 });
        const ops = createK8sSandboxOps({
            image: "sandbox-base:latest",
            namespace: "sandbox",
            farmSource: FIXED_FARM,
            disk: { requestGb: 10, limitGb: 50 },
            sessionPvcRoot: SESSION_PVC_ROOT,
            batchApi: stub.batchApi,
            coreApi: stub.coreApi,
        });
        const result = await ops.teardown({
            sandboxId: "sbx-x",
            host: "h",
            port: 1,
            backend: "k8s",
        });
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
            expect(result.error.type).toBe("teardown_failed");
        }
    });
});

describe("the wait for the end of a machine", () => {
    const gone = Object.assign(new Error("not found"), { code: 404 });

    const down = Object.assign(new Error("down"), { code: 500 });

    test("ends when the Job is gone, and not before, also after a read that failed", async () => {
        let reads = 0;
        const read = () => {
            reads += 1;
            if (reads === 1) return Promise.reject(down);
            return reads < 3 ? Promise.resolve({}) : Promise.reject(gone);
        };

        expect((await waitUntilMachineGone("sbx-1", "k8s.waitUntilGone", read)).isOk()).toBe(true);
        expect(reads).toBe(3);
    });

    test("fails at its limit while the Job stays, and while no read answers", async () => {
        const stays = await waitUntilMachineGone("sbx-1", "k8s.waitUntilGone", () => Promise.resolve({}), 600);
        const unreadable = await waitUntilMachineGone("sbx-1", "k8s.waitUntilGone", () => Promise.reject(down), 600);

        expect(stays._unsafeUnwrapErr()).toMatchObject({ type: "teardown_failed", sandboxId: "sbx-1" });
        expect(unreadable._unsafeUnwrapErr()).toMatchObject({ type: "teardown_failed", status: 500 });
    });
});

describe("k8s isAlive", () => {
    test("Pending / Running → true; Succeeded / Failed → false; missing → false", async () => {
        const states: Array<{ phase: string | undefined; expected: boolean }> = [
            { phase: "Running", expected: true },
            { phase: "Pending", expected: true },
            { phase: "Succeeded", expected: false },
            { phase: "Failed", expected: false },
            { phase: undefined, expected: false },
        ];

        for (const { phase, expected } of states) {
            const stub = stubApis(
                phase === undefined
                    ? []
                    : [
                          {
                              status: { phase },
                              metadata: { name: "p" },
                          },
                      ],
            );
            const ops = createK8sSandboxOps({
                image: "sandbox-base:latest",
                namespace: "sandbox",
                farmSource: FIXED_FARM,
                disk: { requestGb: 10, limitGb: 50 },
                sessionPvcRoot: SESSION_PVC_ROOT,
                batchApi: stub.batchApi,
                coreApi: stub.coreApi,
            });
            const liveness = (
                await ops.isAlive({
                    sandboxId: "sbx-x",
                    host: "h",
                    port: 1,
                    backend: "k8s",
                })
            )._unsafeUnwrap();
            expect(liveness.alive).toBe(expected);
            expect(liveness.passedLimit).toBeUndefined();
        }
    });

    // The texts of the kubelet (`pkg/kubelet/eviction/helpers.go`).
    test.each([
        ["Pod ephemeral local storage usage exceeds the total limit of containers 50Gi. ", "disk"],
        ['Container sandbox exceeded its local ephemeral storage limit "50Gi". ', "disk"],
        ["The node was low on resource: ephemeral-storage. Threshold quantity: 2146223340, available: 1Gi. ", undefined],
    ] as const)("an evicted pod with the message %p gives the limit %p", async (message, passedLimit) => {
        const { ops } = await spawnSandbox([
            { status: { phase: "Running", podIP: "10.0.0.1", conditions: [{ type: "Ready", status: "True" }] }, metadata: { name: "p" } },
            { status: { phase: "Failed", reason: "Evicted", message }, metadata: { name: "p" } },
        ]);

        const liveness = (await ops.isAlive({ sandboxId: "sbx-disk", host: "h", port: 1, backend: "k8s" }))._unsafeUnwrap();

        expect(liveness.alive).toBe(false);
        expect(liveness.passedLimit).toBe(passedLimit);
    });

    test("Failed pod with an OOMKilled container reports the OOM cause", async () => {
        const stub = stubApis([
            {
                status: {
                    phase: "Failed",
                    containerStatuses: [
                        {
                            state: { terminated: { reason: "OOMKilled", exitCode: 137 } },
                            image: "sandbox-base:latest",
                            imageID: "sha256:test",
                            name: "step",
                            ready: false,
                            restartCount: 0,
                        },
                    ],
                },
                metadata: { name: "p" },
            },
        ]);
        const ops = createK8sSandboxOps({
            image: "sandbox-base:latest",
            namespace: "sandbox",
            farmSource: FIXED_FARM,
            disk: { requestGb: 10, limitGb: 50 },
            sessionPvcRoot: SESSION_PVC_ROOT,
            batchApi: stub.batchApi,
            coreApi: stub.coreApi,
        });
        const liveness = (
            await ops.isAlive({
                sandboxId: "sbx-oom",
                host: "h",
                port: 1,
                backend: "k8s",
            })
        )._unsafeUnwrap();
        expect(liveness).toEqual({ alive: false, passedLimit: "memory" });
    });
});

describe("k8s createSandbox — the farm mounts", () => {
    const META = {
        runId: "run-1",
        stepId: "step-a",
        analysisId: "an-1",
        leaseId: "sandboxlease:an-1:run-1-0:1",
        recordTail: RECORD_TAIL,
        resources: { cpu: 1, memoryGb: 1 },
    } as const;

    function opsWith(farmSource: FarmSource, stub: ReturnType<typeof stubApis>, toolchainSource?: "image" | "store") {
        return createK8sSandboxOps({
            image: "sandbox-base:latest",
            namespace: "sandbox",
            farmSource,
            disk: { requestGb: 10, limitGb: 50 },
            toolchainSource,
            sessionPvcRoot: SESSION_PVC_ROOT,
            sessionPvc: "cortex-sessions",
            libStorePvc: "cortex-libs",
            batchApi: stub.batchApi,
            coreApi: stub.coreApi,
        });
    }

    test("the farm mounts as a read-only subPath of the libs PVC, after the store mount", async () => {
        const stub = stubApis([{ status: { phase: "Running", podIP: "10.0.0.2" }, metadata: { name: "sbx-f" } }]);

        (await opsWith(FIXED_FARM, stub).createSandbox(...splitSpawn(META), keyedSandboxIdentity("run-1", "lease#1"), {}))._unsafeUnwrap();

        const container = presentAt(stub.createdJobs, 0).spec?.template.spec?.containers[0];
        if (container === undefined) throw new Error("container is absent");
        const farmMounts = container.volumeMounts;
        if (farmMounts === undefined) throw new Error("volumeMounts is absent");
        const mounts = farmMounts.filter((m) => m.name === "libs");
        expect(mounts.map((m) => ({ mountPath: m.mountPath, subPath: m.subPath, readOnly: m.readOnly }))).toEqual([
            { mountPath: "/mnt/libs", subPath: undefined, readOnly: true },
            { mountPath: "/mnt/libs/current", subPath: "farms/catalog", readOnly: true },
        ]);
    });

    test("a cache location mounts read-write at /mnt/libs/cache through the same claim", async () => {
        const stub = stubApis([{ status: { phase: "Running", podIP: "10.0.0.3" }, metadata: { name: "sbx-c" } }]);
        const source: FarmSource = { kind: "fixed", location: { farmPath: "farms/an-1", cachePath: "caches/an-1" } };

        (await opsWith(source, stub, "image").createSandbox(...splitSpawn(META), keyedSandboxIdentity("run-1", "lease#1"), {}))._unsafeUnwrap();

        const podSpec = presentAt(stub.createdJobs, 0).spec?.template.spec;
        if (podSpec === undefined) throw new Error("podSpec is absent");
        const libsVolume = podSpec.volumes?.find((v) => v.name === "libs");
        if (libsVolume === undefined) throw new Error("libsVolume is absent");
        const claim = libsVolume.persistentVolumeClaim;
        if (claim === undefined) throw new Error("persistentVolumeClaim is absent");
        // The claim carries no volume-level readOnly when the cache writes
        // through it — the per-mount flags keep the store and the farm read-only.
        expect(claim.readOnly).toBeUndefined();

        const cacheContainer = presentAt(podSpec.containers, 0);
        const cacheMounts = cacheContainer.volumeMounts;
        if (cacheMounts === undefined) throw new Error("volumeMounts is absent");
        const mounts = cacheMounts.filter((m) => m.name === "libs");
        expect(mounts.map((m) => ({ mountPath: m.mountPath, subPath: m.subPath, readOnly: m.readOnly }))).toEqual([
            { mountPath: "/mnt/libs", subPath: undefined, readOnly: true },
            { mountPath: "/mnt/libs/farm", subPath: "farms/an-1", readOnly: true },
            { mountPath: "/mnt/libs/cache", subPath: "caches/an-1", readOnly: false },
        ]);
    });

    test("a resolver refusal returns farm_unavailable and creates no Job", async () => {
        const stub = stubApis([]);
        const source: FarmSource = { kind: "per-analysis", resolve: () => Promise.resolve({ kind: "unavailable", reason: "no store yet" }) };

        const result = await opsWith(source, stub).createSandbox(...splitSpawn(META), keyedSandboxIdentity("run-1", "lease#1"), {});

        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
            expect(result.error.type).toBe("farm_unavailable");
            if (result.error.type === "farm_unavailable") expect(result.error.reason).toBe("no store yet");
        }
        expect(stub.createdJobs).toHaveLength(0);
    });

    test("an absolute farm path is refused before any Job is made", async () => {
        const stub = stubApis([]);
        const source: FarmSource = { kind: "fixed", location: { farmPath: "/mnt/libs/farms/x" } };

        const attempt = async (): Promise<void> => {
            (await opsWith(source, stub).createSandbox(...splitSpawn(META), keyedSandboxIdentity("run-1", "lease#1"), {}))._unsafeUnwrap();
        };
        await expect(attempt()).rejects.toThrow("PVC-relative");
        expect(stub.createdJobs).toHaveLength(0);
    });
});

describe("k8s waitForPodReady — the slow pod", () => {
    /** A pod list that answers with `pod` every time, and a clock the sleep advances. */
    function pendingPod(pod: V1Pod) {
        let clock = 0;
        const coreApi: CorePodApi = {
            listNamespacedPod: () => Promise.resolve({ items: [pod] }),
        };
        return {
            coreApi,
            now: () => clock,
            sleep: (ms: number) => {
                clock += ms;

                return Promise.resolve();
            },
        };
    }

    test("asks the host each 2 seconds, and an outage of the third answer ends the wait", async () => {
        const clockedApi = pendingPod({ status: { phase: "Pending" }, metadata: { name: "sbx-asked" } });
        const outage = { reason: "the storage does not answer", suspend: false, transient: true, code: "storage" } as const;
        const answers: ConfirmStart[] = [() => okAsync(undefined), () => okAsync(undefined), () => errAsync(outage)];
        const machine = { session: splitSpawn(DEFAULT_SPAWN)[0], leaseKey: "lease", sandboxId: "sbx-asked" };

        const result = await waitForPodReady(clockedApi.coreApi, "sandbox", "sbx-asked", {
            now: clockedApi.now,
            sleep: clockedApi.sleep,
            confirmStart: () => passGate("confirmStart", presentAt(answers.splice(0, 1), 0)(machine)),
        });

        expect(result._unsafeUnwrapErr()).toEqual({ type: "start_refused", op: "k8s.waitForPodReady", ...outage });
        expect(clockedApi.now()).toBe(4_000);
    });

    test("warns once past a minute, naming the condition the pod waits on", async () => {
        const clockedApi = pendingPod({
            status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", lastTransitionTime: new Date() }] },
            metadata: { name: "sbx-slow" },
        });
        const logger = createCapturingLogger();

        const result = await waitForPodReady(clockedApi.coreApi, "sandbox", "sbx-slow", {
            logger,
            now: clockedApi.now,
            sleep: clockedApi.sleep,
        });

        expect(result.isErr()).toBe(true);
        const warnings = logger.records.filter((r) => r.level === "warn");
        expect(warnings).toHaveLength(1);
        expect(presentAt(warnings, 0).msg).toBe("[k8s-client] sandbox pod is slow to reach Running");
        expect(presentAt(warnings, 0).fields).toMatchObject({ sandboxId: "sbx-slow", phase: "Pending", conditionReason: "Unschedulable" });
        const waitedMs = presentAt(warnings, 0).fields.waitedMs;
        if (typeof waitedMs !== "number") throw new Error("the log carries a numeric waitedMs");
        expect(waitedMs).toBeGreaterThanOrEqual(60_000);
    });

    test("says nothing about a pod that comes up inside the minute", async () => {
        const clockedApi = pendingPod({ status: { phase: "Running", podIP: "10.0.0.9" }, metadata: { name: "sbx-fast" } });
        const logger = createCapturingLogger();

        const result = await waitForPodReady(clockedApi.coreApi, "sandbox", "sbx-fast", {
            logger,
            now: clockedApi.now,
            sleep: clockedApi.sleep,
        });

        expect(result._unsafeUnwrap()).toEqual({ podIP: "10.0.0.9", podName: "sbx-fast" });
        expect(logger.records).toEqual([]);
    });
});
