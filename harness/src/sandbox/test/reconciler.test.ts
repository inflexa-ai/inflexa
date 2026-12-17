/**
 * The sandbox reconciler: the decision on a managed machine, the machine sweep, and the lease sweep over a real
 * lease table.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { clearIdleMachine, readLease, requestLease, setMachine, tryGrant } from "../../state/sandbox-leases.js";
import { tailWritePrefix } from "../../workspace/paths.js";
import { leaseRecordTail } from "../lease-names.js";
import { classifyManaged, leaseRecordsDirOf, reconcileOnce, type ReconcilerDeps } from "../reconciler.js";
import type { ManagedSandbox, SandboxLiveness, SandboxRef } from "../types.js";

const GRACE = 10 * 60_000;
const NOW = 1_000_000_000;

function managed(sandboxId: string, ownerWorkflowId: string | null, createdAtMs: number | null = NOW): ManagedSandbox {
    return { sandboxId, ownerWorkflowId, createdAtMs };
}

describe("classifyManaged", () => {
    test("leaves a machine whose lease workflow still runs", () => {
        for (const status of ["PENDING", "ENQUEUED", "RUNNING"]) {
            expect(classifyManaged(managed("s", "lw-1"), { status }, NOW, GRACE)).toBe("leave");
        }
    });

    test("removes a machine whose lease workflow is terminal, whatever its age", () => {
        for (const status of ["SUCCESS", "ERROR", "CANCELLED"]) {
            expect(classifyManaged(managed("s", "lw-1", NOW), { status }, NOW, GRACE)).toBe("remove");
        }
    });

    test("a machine with no resolved owner waits out the grace, and then only a dead one goes", () => {
        expect(classifyManaged(managed("s", null, NOW - 1000), null, NOW, GRACE)).toBe("leave");
        expect(classifyManaged(managed("s", "lw-gone", NOW - GRACE * 10), null, NOW, GRACE)).toBe("remove-if-dead");
        expect(classifyManaged(managed("s", null, null), null, NOW, GRACE)).toBe("remove-if-dead");
    });
});

let pool: Pool;
let drop: () => Promise<void>;
let root: string;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("sandbox-reconciler"));
    root = await mkdtemp(join(tmpdir(), "harness-reconciler-"));
});

afterEach(async () => {
    await drop();
    await rm(root, { recursive: true, force: true });
});

const MACHINE: SandboxRef = { sandboxId: "sbx-lw-1", host: "127.0.0.1", port: 8765, backend: "docker" };

type Sweep = {
    readonly deps: ReconcilerDeps;
    readonly removed: string[];
    readonly canceled: string[];
};

function sweep(
    statuses: Readonly<Record<string, string>>,
    machines: readonly ManagedSandbox[] = [],
    liveness: SandboxLiveness = { alive: false, oomKilled: false },
): Sweep {
    const removed: string[] = [];
    const canceled: string[] = [];
    return {
        removed,
        canceled,
        deps: {
            pool,
            sandboxClient: {
                listManagedSandboxes: () => Promise.resolve([...machines]),
                isAliveById: () => Promise.resolve(liveness),
                teardownById: (sandboxId) => {
                    removed.push(sandboxId);
                    return Promise.resolve();
                },
                teardown: (ref) => {
                    removed.push(ref.sandboxId);
                    return Promise.resolve();
                },
            },
            resolveWorkspaceRoot: (id) => Promise.resolve(join(root, id)),
            getStatus: (workflowId) => {
                const status = statuses[workflowId];
                return Promise.resolve(status === undefined ? null : { status });
            },
            cancel: (workflowId) => {
                canceled.push(workflowId);
                return Promise.resolve();
            },
            nowMs: () => NOW,
            graceMs: GRACE,
        },
    };
}

async function grantedLease(leaseWorkflowId: string, leaseKey: string, ownerWorkflowId: string): Promise<void> {
    (
        await requestLease(pool, {
            leaseWorkflowId,
            leaseKey,
            generation: 1,
            analysisId: "a1",
            ownerWorkflowId,
            workKind: "run",
            workId: "run-1",
            requested: { cpu: 1, memoryGb: 2 },
        })
    )._unsafeUnwrap();
    (await tryGrant(pool, leaseWorkflowId, undefined))._unsafeUnwrap();
    (await setMachine(pool, leaseWorkflowId, MACHINE, 1))._unsafeUnwrap();
}

describe("reconcileOnce — the machines", () => {
    test("removes the machine of an ended lease workflow, leaves a live one, and keeps a live unattributed one", async () => {
        const { deps, removed } = sweep(
            { "lw-ended": "CANCELLED", "lw-live": "PENDING" },
            [managed("sbx-ended", "lw-ended"), managed("sbx-live", "lw-live"), managed("sbx-unknown", "lw-gone", NOW - GRACE * 2)],
            { alive: true, oomKilled: false },
        );

        const summary = await reconcileOnce(deps);

        expect(removed).toEqual(["sbx-ended"]);
        expect(summary).toMatchObject({ managedCount: 3, removedCount: 1, liveUnattributed: 1 });
    });

    test("removes an unattributed machine past the grace when the probe finds it dead", async () => {
        const { deps, removed } = sweep({}, [managed("sbx-dead", null, NOW - GRACE * 2)]);

        await reconcileOnce(deps);

        expect(removed).toEqual(["sbx-dead"]);
    });
});

describe("reconcileOnce — the leases", () => {
    test("releases a lease whose lease workflow ended, removes its machine, and deletes its records", async () => {
        await grantedLease("lw-1", "k1", "owner-1");
        const records = tailWritePrefix({ workspaceRoot: join(root, "a1"), tail: leaseRecordTail("k1") });
        await mkdir(records, { recursive: true });
        const { deps, removed } = sweep({ "lw-1": "CANCELLED", "owner-1": "SUCCESS" });

        const summary = await reconcileOnce(deps);

        expect(summary.leasesReleased).toBe(1);
        expect((await readLease(pool, "lw-1"))._unsafeUnwrap()).toMatchObject({ state: "released", releaseReason: "lease-workflow-ended" });
        expect(removed).toEqual([MACHINE.sandboxId]);
        expect(
            await stat(records).then(
                () => "present",
                () => "absent",
            ),
        ).toBe("absent");
    });

    test("releases an idle lease whose lease workflow ended", async () => {
        await grantedLease("lw-1", "k1", "owner-1");
        await pool.query("UPDATE cortex_sandbox_leases SET last_used_at = now() - interval '1 hour'");
        (await clearIdleMachine(pool, "lw-1", 1, 60_000))._unsafeUnwrap();
        const { deps, removed } = sweep({ "lw-1": "CANCELLED", "owner-1": "SUCCESS" });

        const summary = await reconcileOnce(deps);

        expect(summary.leasesReleased).toBe(1);
        expect((await readLease(pool, "lw-1"))._unsafeUnwrap()).toMatchObject({ state: "released", releaseReason: "lease-workflow-ended" });
        expect(removed).toEqual([]);
    });

    test("cancels a live lease workflow whose owner ended", async () => {
        await grantedLease("lw-1", "k1", "owner-1");
        const { deps, canceled } = sweep({ "lw-1": "PENDING", "owner-1": "ERROR" });

        const summary = await reconcileOnce(deps);

        expect(canceled).toEqual(["lw-1"]);
        expect(summary.leasesCanceled).toBe(1);
        expect((await readLease(pool, "lw-1"))._unsafeUnwrap()?.state).toBe("granted");
    });

    test("keeps a request with no workflow while its owner runs, and releases it after the owner ends", async () => {
        (
            await requestLease(pool, {
                leaseWorkflowId: "lw-2",
                leaseKey: "k2",
                generation: 1,
                analysisId: "a1",
                ownerWorkflowId: "owner-2",
                workKind: "run",
                workId: "run-1",
                requested: { cpu: 1, memoryGb: 2 },
            })
        )._unsafeUnwrap();

        await reconcileOnce(sweep({ "owner-2": "PENDING" }).deps);
        expect((await readLease(pool, "lw-2"))._unsafeUnwrap()?.state).toBe("requested");

        await reconcileOnce(sweep({ "owner-2": "SUCCESS" }).deps);
        expect((await readLease(pool, "lw-2"))._unsafeUnwrap()?.state).toBe("released");
    });

    test("reads a lease row of a source, and removes its records from the root that the row records", async () => {
        const indexRootPath = join(root, "sources", "src-1", "profile");
        (
            await requestLease(pool, {
                indexRootId: "src-1",
                rootPath: indexRootPath,
                leaseWorkflowId: "lw-src",
                leaseKey: "k-src",
                generation: 1,
                ownerWorkflowId: "owner-src",
                workKind: "profile",
                workId: "profile-src",
                requested: { cpu: 1, memoryGb: 2 },
            })
        )._unsafeUnwrap();
        (await tryGrant(pool, "lw-src", undefined))._unsafeUnwrap();
        (await setMachine(pool, "lw-src", MACHINE, 1))._unsafeUnwrap();
        const records = tailWritePrefix({ workspaceRoot: indexRootPath, tail: leaseRecordTail("k-src") });
        await mkdir(records, { recursive: true });
        // No analysis owns the lease, thus a resolve of an analysis root fails the sweep of the lease.
        const { deps, removed } = sweep({ "lw-src": "CANCELLED", "owner-src": "SUCCESS" });
        const noAnalysisRoot = { ...deps, resolveWorkspaceRoot: (id: string) => Promise.reject(new Error(`no analysis ${id}`)) };

        const summary = await reconcileOnce(noAnalysisRoot);

        expect(summary.leasesReleased).toBe(1);
        expect((await readLease(pool, "lw-src"))._unsafeUnwrap()).toMatchObject({ indexRootId: "src-1", rootPath: indexRootPath, state: "released" });
        expect(removed).toEqual([MACHINE.sandboxId]);
        expect(
            await stat(records).then(
                () => "present",
                () => "absent",
            ),
        ).toBe("absent");
    });
});

describe("the records directory of a lease", () => {
    test("takes the root of the analysis for an analysis lease, and the recorded root for a source lease", async () => {
        const resolve = (id: string): Promise<string> => Promise.resolve(join(root, id));
        expect(await leaseRecordsDirOf({ analysisId: "a1", leaseKey: "k1" }, resolve)).toBe(
            tailWritePrefix({ workspaceRoot: join(root, "a1"), tail: leaseRecordTail("k1") }),
        );
        expect(await leaseRecordsDirOf({ indexRootId: "s1", rootPath: "/srv/any/name/profile", leaseKey: "k1" }, resolve)).toBe(
            tailWritePrefix({ workspaceRoot: "/srv/any/name/profile", tail: leaseRecordTail("k1") }),
        );
    });

    test("refuses a source root that is not the profile tree of a source", async () => {
        const resolve = (id: string): Promise<string> => Promise.resolve(join(root, id));
        await expect(leaseRecordsDirOf({ indexRootId: "s1", rootPath: "/srv/s1/files", leaseKey: "k1" }, resolve)).rejects.toThrow(
            "the root of a lease of the index root s1 is not the profile tree of an index root",
        );
    });
});
