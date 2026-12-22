/** The sweep of the sandbox reconciler over a real lease table: the machines, the leases, and the rows that end. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { nameMachine, readLease, releaseLease, requestLease, setMachine, tryGrant, type LeaseState } from "../../state/sandbox-leases.js";
import { tailWritePrefix } from "../../workspace/paths.js";
import { leaseRecordsDirOf, leaseRecordTail } from "../lease-names.js";
import { reconcileOnce, type ReconcilerDeps } from "../reconciler.js";
import type { ManagedSandbox } from "../types.js";

const GRACE = 10 * 60_000;
const IDLE = 60_000;
const NOW = 1_000_000_000;

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("sandbox-reconciler"));
});

afterEach(async () => {
    await drop();
});

function managed(sandboxId: string, leaseId: string | null, createdAtMs: number | null = NOW): ManagedSandbox {
    return { sandboxId, leaseId, createdAtMs };
}

type Sweep = { readonly deps: ReconcilerDeps; readonly removed: string[]; readonly released: string[]; readonly ticked: string[] };

function sweep(opts: { readonly machines?: readonly ManagedSandbox[]; readonly running?: readonly string[]; readonly alive?: readonly string[] }): Sweep {
    const removed: string[] = [];
    const released: string[] = [];
    const ticked: string[] = [];
    return {
        removed,
        released,
        ticked,
        deps: {
            pool,
            sandboxClient: {
                listManagedSandboxes: () => Promise.resolve([...(opts.machines ?? [])]),
                isAliveById: (sandboxId) => Promise.resolve({ alive: opts.alive?.includes(sandboxId) ?? false, oomKilled: false }),
                teardownById: (sandboxId) => {
                    if (sandboxId === "sbx-stuck") return Promise.reject(new Error("the backend does not answer"));
                    removed.push(sandboxId);
                    return Promise.resolve();
                },
            },
            idlePeriodMs: IDLE,
            running: (ids) => Promise.resolve(new Set(ids.filter((id) => opts.running?.includes(id)))),
            cancelStarts: () => Promise.resolve(),
            release: (lease) => {
                if (lease.leaseId === "stuck") return Promise.reject(new Error("the mailbox does not answer"));
                released.push(lease.leaseId);
                return Promise.resolve();
            },
            tick: (lease) => {
                ticked.push(lease.leaseId);
                return Promise.resolve();
            },
            nowMs: () => NOW,
            graceMs: GRACE,
        },
    };
}

/** A granted lease `leaseId` of the owner `owner-{leaseId}` with the machine `sbx-{leaseId}`. */
async function grantedLease(leaseId: string): Promise<void> {
    const requested = { cpu: 1, memoryGb: 2 };
    (
        await requestLease(pool, {
            leaseId,
            leaseKey: leaseId,
            analysisId: "a1",
            ownerWorkflowId: `owner-${leaseId}`,
            workKind: "run",
            workId: "run-1",
            requested,
        })
    )._unsafeUnwrap();
    (await tryGrant(pool, leaseId, undefined))._unsafeUnwrap();
    (await nameMachine(pool, leaseId, `sbx-${leaseId}`))._unsafeUnwrap();
    (await setMachine(pool, leaseId, { sandboxId: `sbx-${leaseId}`, host: "127.0.0.1", port: 8765, backend: "docker" }))._unsafeUnwrap();
}

async function unusedFor(leaseId: string, interval: string): Promise<void> {
    await pool.query("UPDATE cortex_sandbox_leases SET last_used_at = now() - $2::interval WHERE lease_id = $1", [leaseId, interval]);
}

async function stateOf(leaseId: string): Promise<LeaseState | undefined> {
    return (await readLease(pool, leaseId))._unsafeUnwrap()?.state;
}

describe("the machines", () => {
    test("keeps the current machine of a granted lease, and removes each other machine of a known lease", async () => {
        await grantedLease("l1");
        await grantedLease("l2");
        (await releaseLease(pool, "l2"))._unsafeUnwrap();
        const { deps, removed } = sweep({ machines: [managed("sbx-old", "l1"), managed("sbx-l1", "l1"), managed("sbx-l2", "l2")], running: ["owner-l1"] });

        const summary = await reconcileOnce(deps);

        expect(removed).toEqual(["sbx-old", "sbx-l2"]);
        expect(summary).toEqual({ managedCount: 3, removedCount: 2, liveUnattributed: 0, leasesEnded: 0 });
    });

    test("keeps a machine that starts, because its row has the name before the spawn", async () => {
        await grantedLease("l1");
        (await nameMachine(pool, "l1", "sbx-next"))._unsafeUnwrap();
        const { deps, removed } = sweep({ machines: [managed("sbx-l1", "l1"), managed("sbx-next", "l1")], running: ["owner-l1"] });

        await reconcileOnce(deps);

        expect(removed).toEqual(["sbx-l1"]);
    });

    test("removes a machine with no lease row only past the grace and when it is dead", async () => {
        const old = NOW - GRACE * 2;
        const machines = [managed("sbx-young", null), managed("sbx-dead", "gone", old), managed("sbx-alive", "gone", old), managed("sbx-no-age", null, null)];
        const { deps, removed } = sweep({ machines, alive: ["sbx-alive"] });

        const summary = await reconcileOnce(deps);

        expect(removed).toEqual(["sbx-dead", "sbx-no-age"]);
        expect(summary.liveUnattributed).toBe(1);
    });

    test("continues past a teardown that fails", async () => {
        const old = NOW - GRACE * 2;
        const { deps, removed } = sweep({ machines: [managed("sbx-stuck", null, old), managed("sbx-dead", null, old)] });

        await reconcileOnce(deps);

        expect(removed).toEqual(["sbx-dead"]);
    });
});

describe("the leases", () => {
    test("releases a lease whose owner ended, and ticks only a lease that no exec used for the idle period", async () => {
        await grantedLease("ended");
        await grantedLease("quiet");
        await grantedLease("idle");
        await unusedFor("ended", "1 hour");
        await unusedFor("idle", "1 hour");
        const { deps, released, ticked } = sweep({ running: ["owner-quiet", "owner-idle"] });

        await reconcileOnce(deps);

        expect(released).toEqual(["ended"]);
        expect(ticked).toEqual(["idle"]);
    });

    test("releases the other ended leases when the release of one fails", async () => {
        await grantedLease("stuck");
        await grantedLease("l1");
        await grantedLease("l2");
        const { deps, released } = sweep({});

        const summary = await reconcileOnce(deps);

        expect(released.sort()).toEqual(["l1", "l2"]);
        expect(summary.leasesEnded).toBe(2);
    });

    test("releases a request whose owner ended, and keeps it while the owner runs", async () => {
        const requested = { cpu: 1, memoryGb: 2 };
        (
            await requestLease(pool, { leaseId: "l1", leaseKey: "l1", analysisId: "a1", ownerWorkflowId: "owner", workKind: "run", workId: "run-1", requested })
        )._unsafeUnwrap();
        const running = sweep({ running: ["owner"] });
        const ended = sweep({});

        await reconcileOnce(running.deps);
        await reconcileOnce(ended.deps);

        expect(running.released).toEqual([]);
        expect(ended.released).toEqual(["l1"]);
    });

    test("deletes the row of a released lease after the backend has no machine of it", async () => {
        await grantedLease("gone");
        await grantedLease("stuck");
        await grantedLease("fresh");
        for (const leaseId of ["gone", "stuck", "fresh"]) (await releaseLease(pool, leaseId))._unsafeUnwrap();
        await unusedFor("gone", "1 hour");
        await unusedFor("stuck", "1 hour");

        await reconcileOnce(sweep({ machines: [managed("sbx-stuck", "stuck")] }).deps);

        expect(await Promise.all(["gone", "stuck", "fresh"].map(stateOf))).toEqual([undefined, "released", "released"]);
    });
});

describe("the records directory of a lease", () => {
    const resolve = (id: string): Promise<string> => Promise.resolve(join(tmpdir(), id));

    test("takes the root of the analysis for an analysis lease, and the recorded root for a source lease", async () => {
        expect(await leaseRecordsDirOf({ analysisId: "a1", leaseId: "k1" }, resolve)).toBe(
            tailWritePrefix({ workspaceRoot: join(tmpdir(), "a1"), tail: leaseRecordTail("k1") }),
        );
        expect(await leaseRecordsDirOf({ indexRootId: "s1", rootPath: "/srv/any/name/profile", leaseId: "k1" }, resolve)).toBe(
            tailWritePrefix({ workspaceRoot: "/srv/any/name/profile", tail: leaseRecordTail("k1") }),
        );
    });

    test("refuses a source root that is not the profile tree of a source", async () => {
        await expect(leaseRecordsDirOf({ indexRootId: "s1", rootPath: "/srv/s1/files", leaseId: "k1" }, resolve)).rejects.toThrow(
            "the root of a lease of the index root s1 is not the profile tree of an index root",
        );
    });
});
