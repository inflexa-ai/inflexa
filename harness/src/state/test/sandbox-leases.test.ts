/**
 * The rows of `cortex_sandbox_leases`: one row for each lease and one active lease for each key, the strict order of
 * the grants against the budget, the clears that keep the machine of an exec that starts, and the rules of the table.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import type { ResourceSpec } from "../../config/resource-limits.js";
import {
    activeLease,
    allLeases,
    clearIdleMachine,
    clearMachine,
    deleteReleasedLeases,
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
    type LeaseRecord,
} from "../sandbox-leases.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("sandbox-leases"));
});

afterEach(async () => {
    await drop();
});

const MACHINE = { sandboxId: "sbx-1", host: "127.0.0.1", port: 8765, backend: "docker" as const };

async function request(leaseId: string, leaseKey: string, requested: ResourceSpec, ownerWorkflowId = leaseKey): Promise<void> {
    (await requestLease(pool, { leaseId, leaseKey, analysisId: "a1", ownerWorkflowId, workKind: "run", workId: "run-1", requested }))._unsafeUnwrap();
}

async function read(leaseId: string): Promise<LeaseRecord | undefined> {
    return (await readLease(pool, leaseId))._unsafeUnwrap();
}

/** A granted lease `l-1` of the key `k` that has a machine. */
async function granted(): Promise<void> {
    await request("l-1", "k", { cpu: 1, memoryGb: 2 });
    (await tryGrant(pool, "l-1", undefined))._unsafeUnwrap();
    (await nameMachine(pool, "l-1", MACHINE.sandboxId))._unsafeUnwrap();
    (await setMachine(pool, "l-1", MACHINE))._unsafeUnwrap();
}

/** Move the request time of a lease, thus a test sets the order of the queue. */
async function requestedAt(leaseId: string, iso: string): Promise<void> {
    await pool.query({ text: "UPDATE cortex_sandbox_leases SET requested_at = $2::timestamptz WHERE lease_id = $1", values: [leaseId, iso] });
}

async function unusedForAnHour(): Promise<void> {
    await pool.query("UPDATE cortex_sandbox_leases SET last_used_at = now() - interval '1 hour'");
}

async function head(): Promise<string | undefined> {
    const { rows } = await pool.query<{ lease_id: string }>(
        "SELECT lease_id FROM cortex_sandbox_leases WHERE state = 'requested' ORDER BY requested_at, lease_id LIMIT 1",
    );
    return rows[0]?.lease_id;
}

describe("the migration", () => {
    it("drops sandbox_ref from the step rows", async () => {
        const { rows } = await pool.query<{ column_name: string }>(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_step_executions'",
        );
        expect(rows.map((row) => row.column_name)).not.toContain("sandbox_ref");
    });
});

describe("the request of a lease", () => {
    const size = { cpu: 1, memoryGb: 2 };

    it("writes nothing for a key that holds a lease, and gives no error", async () => {
        await granted();
        const before = await read("l-1");

        await request("l-2", "k", { cpu: 4, memoryGb: 8 }, "other-owner");

        expect(await read("l-2")).toBeUndefined();
        expect(await read("l-1")).toEqual(before);
        expect((await activeLease(pool, "k"))._unsafeUnwrap()?.leaseId).toBe("l-1");
    });

    it("writes one active row for two requests of one key at the same time", async () => {
        const keys = Array.from({ length: 25 }, (_, index) => `k-${index}`);
        for (const key of keys) await Promise.all([request(`${key}:a`, key, size), request(`${key}:b`, key, size)]);

        const leases = (await allLeases(pool))._unsafeUnwrap();
        expect(leases.map((lease) => [lease.leaseKey, lease.state]).sort()).toEqual(keys.map((key) => [key, "requested"]).sort());
    });

    it("gives a request after a release its own row, and no function with the old id changes that row", async () => {
        await granted();
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();
        const released = await read("l-1");

        await request("l-2", "k", size, "other-owner");
        (await tryGrant(pool, "l-2", undefined))._unsafeUnwrap();
        (await nameMachine(pool, "l-2", "sbx-2"))._unsafeUnwrap();
        (await setMachine(pool, "l-2", { ...MACHINE, sandboxId: "sbx-2" }))._unsafeUnwrap();
        await unusedForAnHour();
        const current = await read("l-2");

        expect((await nameMachine(pool, "l-1", "sbx-3"))._unsafeUnwrap()).toBe(false);
        expect((await setMachine(pool, "l-1", { ...MACHINE, sandboxId: "sbx-2" }))._unsafeUnwrap()).toBe(false);
        expect((await clearMachine(pool, "l-1", "sbx-2"))._unsafeUnwrap()).toBe(false);
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();
        expect((await touchLease(pool, "l-1"))._unsafeUnwrap()).toBeUndefined();

        expect(await read("l-2")).toEqual(current);
        expect(current).toMatchObject({ state: "granted", sandboxId: "sbx-2", machine: { sandboxId: "sbx-2" } });
        const swept = (await allLeases(pool))._unsafeUnwrap().find((lease) => lease.leaseId === "l-2");
        expect(swept?.unusedMs).toBeGreaterThanOrEqual(3_600_000);
        expect(await read("l-1")).toEqual(released);
        expect(released).toMatchObject({ state: "released", sandboxId: MACHINE.sandboxId });
    });

    it("never starts a released row again", async () => {
        await granted();
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();
        const released = await read("l-1");

        const again = await requestLease(pool, {
            leaseId: "l-1",
            leaseKey: "k",
            analysisId: "a1",
            ownerWorkflowId: "other-owner",
            workKind: "run",
            workId: "run-2",
            requested: size,
        });

        expect(again._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_sandbox_leases_pkey" });
        expect(await read("l-1")).toEqual(released);
    });
});

describe("the machine names of a key", () => {
    async function machineOf(leaseId: string, leaseKey: string, sandboxId: string): Promise<void> {
        await request(leaseId, leaseKey, { cpu: 1, memoryGb: 2 });
        (await tryGrant(pool, leaseId, undefined))._unsafeUnwrap();
        (await nameMachine(pool, leaseId, sandboxId))._unsafeUnwrap();
    }

    it("gives the names of the released rows and of the active row, and no name of another key", async () => {
        await machineOf("l-1", "k", "sbx-1");
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();
        // A lease that ended before its first machine has no name.
        await request("l-2", "k", { cpu: 1, memoryGb: 2 });
        (await releaseLease(pool, "l-2"))._unsafeUnwrap();
        await machineOf("l-3", "k", "sbx-3");
        await machineOf("l-other", "k-other", "sbx-other");

        expect((await machineNamesOfKey(pool, "k"))._unsafeUnwrap().sort()).toEqual(["sbx-1", "sbx-3"]);
        expect((await machineNamesOfKey(pool, "k-none"))._unsafeUnwrap()).toEqual([]);
    });
});

describe("the leases of an owner", () => {
    it("gives each lease of the owners that is not released", async () => {
        await request("l-a", "owner-a", { cpu: 1, memoryGb: 2 });
        await request("l-b", "owner-b", { cpu: 1, memoryGb: 2 });
        await request("l-c", "owner-c", { cpu: 1, memoryGb: 2 });
        (await releaseLease(pool, "l-b"))._unsafeUnwrap();

        const owned = (await leasesOwnedBy(pool, ["owner-a", "owner-b"]))._unsafeUnwrap();

        expect(owned.map((lease) => lease.leaseId)).toEqual(["l-a"]);
    });
});

describe("the grant", () => {
    it("grants each request at once with no budget", async () => {
        await request("l-1", "k1", { cpu: 64, memoryGb: 512 });
        expect((await tryGrant(pool, "l-1", undefined))._unsafeUnwrap()).toEqual({ kind: "granted", size: { cpu: 64, memoryGb: 512 } });
    });

    it("holds a request that does not fit beside the granted leases", async () => {
        const budget = { cpu: 4, memoryGb: 16 };
        await request("l-a", "ka", { cpu: 4, memoryGb: 16 });
        await request("l-b", "kb", { cpu: 1, memoryGb: 2 });
        await requestedAt("l-a", "2026-10-30T10:00:00Z");
        await requestedAt("l-b", "2026-10-30T10:00:01Z");

        expect((await tryGrant(pool, "l-a", budget))._unsafeUnwrap().kind).toBe("granted");
        expect((await tryGrant(pool, "l-b", budget))._unsafeUnwrap()).toEqual({ kind: "waiting" });

        (await releaseLease(pool, "l-a"))._unsafeUnwrap();
        expect((await tryGrant(pool, "l-b", budget))._unsafeUnwrap().kind).toBe("granted");
    });

    it("grants in the order of the requests: a later small request does not pass an older large one", async () => {
        const budget = { cpu: 4, memoryGb: 16 };
        await request("l-held", "kh", { cpu: 2, memoryGb: 8 });
        await request("l-r1", "k1", { cpu: 4, memoryGb: 16 });
        await request("l-r2", "k2", { cpu: 1, memoryGb: 2 });
        await requestedAt("l-held", "2026-10-30T10:00:00Z");
        await requestedAt("l-r1", "2026-10-30T10:00:01Z");
        await requestedAt("l-r2", "2026-10-30T10:00:02Z");
        expect((await tryGrant(pool, "l-held", budget))._unsafeUnwrap().kind).toBe("granted");

        expect((await tryGrant(pool, "l-r2", budget))._unsafeUnwrap()).toEqual({ kind: "waiting" });
        expect((await tryGrant(pool, "l-r1", budget))._unsafeUnwrap()).toEqual({ kind: "waiting" });
    });

    it("answers released for a lease that ended before its grant, and for a lease with no row", async () => {
        await request("l-1", "k", { cpu: 1, memoryGb: 2 });
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();
        expect((await tryGrant(pool, "l-1", undefined))._unsafeUnwrap()).toEqual({ kind: "released" });
        expect((await tryGrant(pool, "l-none", undefined))._unsafeUnwrap()).toEqual({ kind: "released" });
    });

    it("answers released for a release that commits while the grant runs", async () => {
        await request("l-1", "k", { cpu: 1, memoryGb: 2 });
        const releaser = await pool.connect();
        try {
            await releaser.query("BEGIN");
            (await releaseLease(releaser, "l-1"))._unsafeUnwrap();
            const grant = tryGrant(pool, "l-1", undefined);
            // Commit after the grant waits for the row, thus the two transactions overlap on each run.
            for (let waiting = 0; waiting === 0;) {
                const { rows } = await releaser.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted");
                waiting = rows[0]?.n ?? 0;
            }
            await releaser.query("COMMIT");

            expect((await grant)._unsafeUnwrap()).toEqual({ kind: "released" });
        } finally {
            releaser.release();
        }
        expect((await read("l-1"))?.state).toBe("released");
    });
});

describe("an idle lease", () => {
    const budget = { cpu: 4, memoryGb: 16 };

    async function idleHolder(): Promise<void> {
        await request("l-idle", "ki", { cpu: 4, memoryGb: 16 });
        await requestedAt("l-idle", "2026-10-30T10:00:00Z");
        (await tryGrant(pool, "l-idle", budget))._unsafeUnwrap();
        await unusedForAnHour();
        (await clearIdleMachine(pool, "l-idle", 60_000))._unsafeUnwrap();
    }

    it("holds no capacity and no place in the queue, and asks for no grant", async () => {
        await idleHolder();
        await request("l-next", "kn", { cpu: 4, memoryGb: 16 });
        await requestedAt("l-next", "2026-10-30T10:00:05Z");

        expect(await head()).toBe("l-next");
        expect((await tryGrant(pool, "l-idle", undefined))._unsafeUnwrap()).toEqual({ kind: "waiting" });
        expect((await tryGrant(pool, "l-next", budget))._unsafeUnwrap().kind).toBe("granted");
    });

    it("goes to the front of the queue with its first request time when an exec wakes it", async () => {
        await idleHolder();
        await request("l-later", "kl", { cpu: 1, memoryGb: 2 });
        await requestedAt("l-later", "2026-10-30T10:00:05Z");

        expect((await wakeIdleLease(pool, "l-idle"))._unsafeUnwrap()).toBe(true);
        expect((await wakeIdleLease(pool, "l-idle"))._unsafeUnwrap()).toBe(false);
        expect((await read("l-idle"))?.state).toBe("requested");
        expect((await tryGrant(pool, "l-later", budget))._unsafeUnwrap()).toEqual({ kind: "waiting" });
        expect((await tryGrant(pool, "l-idle", budget))._unsafeUnwrap()).toEqual({ kind: "granted", size: { cpu: 4, memoryGb: 16 } });
    });
});

describe("the machine of a lease", () => {
    it("names the next machine of a granted lease before its spawn, and drops the machine of the row", async () => {
        await request("l-1", "k", { cpu: 1, memoryGb: 2 });
        expect((await nameMachine(pool, "l-1", "sbx-1"))._unsafeUnwrap()).toBe(false);
        expect((await read("l-1"))?.sandboxId).toBeUndefined();
        (await tryGrant(pool, "l-1", undefined))._unsafeUnwrap();

        expect((await nameMachine(pool, "l-1", "sbx-1"))._unsafeUnwrap()).toBe(true);
        (await setMachine(pool, "l-1", MACHINE))._unsafeUnwrap();
        expect((await nameMachine(pool, "l-1", "sbx-2"))._unsafeUnwrap()).toBe(true);

        const lease = await read("l-1");
        expect(lease?.sandboxId).toBe("sbx-2");
        expect(lease?.machine).toBeUndefined();
    });

    it("records only the machine that the row names, with its exec token", async () => {
        await granted();
        (await nameMachine(pool, "l-1", "sbx-2"))._unsafeUnwrap();

        expect((await setMachine(pool, "l-1", MACHINE))._unsafeUnwrap()).toBe(false);
        expect((await read("l-1"))?.machine).toBeUndefined();
        expect((await setMachine(pool, "l-1", { ...MACHINE, sandboxId: "sbx-2", execToken: "d".repeat(64) }))._unsafeUnwrap()).toBe(true);
        expect((await read("l-1"))?.machine?.execToken).toBe("d".repeat(64));
    });

    it("records no machine for a lease that a release ended while its machine started", async () => {
        await request("l-1", "k", { cpu: 1, memoryGb: 2 });
        (await tryGrant(pool, "l-1", undefined))._unsafeUnwrap();
        (await nameMachine(pool, "l-1", MACHINE.sandboxId))._unsafeUnwrap();
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();

        expect((await setMachine(pool, "l-1", MACHINE))._unsafeUnwrap()).toBe(false);
        expect((await read("l-1"))?.machine).toBeUndefined();
    });

    it("clears a lost machine one time, keeps its name, and ignores a report of a different machine", async () => {
        await granted();

        expect((await clearMachine(pool, "l-1", "sbx-0"))._unsafeUnwrap()).toBe(false);
        expect((await clearMachine(pool, "l-1", "sbx-1"))._unsafeUnwrap()).toBe(true);
        expect((await clearMachine(pool, "l-1", "sbx-1"))._unsafeUnwrap()).toBe(false);

        const lease = await read("l-1");
        expect(lease?.machine).toBeUndefined();
        expect(lease?.sandboxId).toBe("sbx-1");
    });

    it("moves a lease that no exec used to idle, with no machine", async () => {
        await granted();
        await unusedForAnHour();

        expect((await clearIdleMachine(pool, "l-1", 60_000))._unsafeUnwrap()).toBe(true);

        const lease = await read("l-1");
        expect(lease?.machine).toBeUndefined();
        expect(lease?.state).toBe("idle");
        expect((await touchLease(pool, "l-1"))._unsafeUnwrap()).toBeUndefined();
    });

    it("keeps the machine of a lease that an exec touched", async () => {
        await granted();
        await unusedForAnHour();
        expect((await touchLease(pool, "l-1"))._unsafeUnwrap()).toEqual({ machine: MACHINE });

        expect((await clearIdleMachine(pool, "l-1", 60_000))._unsafeUnwrap()).toBe(false);
        expect((await read("l-1"))?.machine).toEqual(MACHINE);
    });

    it("releases with no machine, and a second release changes nothing", async () => {
        await granted();
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();
        await unusedForAnHour();

        (await releaseLease(pool, "l-1"))._unsafeUnwrap();

        const [lease] = (await allLeases(pool))._unsafeUnwrap();
        expect(lease?.state).toBe("released");
        expect(lease?.machine).toBeUndefined();
        expect(lease?.unusedMs).toBeGreaterThanOrEqual(3_600_000);
        expect((await touchLease(pool, "l-1"))._unsafeUnwrap()).toBeUndefined();
    });

    it("refuses a row that breaks a rule of the table", async () => {
        await granted();
        const update = (set: string): Promise<unknown> => pool.query(`UPDATE cortex_sandbox_leases SET ${set}`);

        await expect(update("state = 'waiting', machine = NULL")).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_state_check" });
        await expect(update("granted = NULL")).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_grant_check" });
        await expect(update("state = 'idle'")).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_machine_check" });
        await expect(update("sandbox_id = 'sbx-2'")).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_machine_check" });
        await expect(update("sandbox_id = NULL")).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_machine_check" });
    });
});

describe("the released leases", () => {
    it("deletes each released row that is old and not kept", async () => {
        for (const leaseId of ["l-old", "l-kept", "l-new", "l-open"]) await request(leaseId, leaseId, { cpu: 1, memoryGb: 2 });
        for (const leaseId of ["l-old", "l-kept", "l-new"]) (await releaseLease(pool, leaseId))._unsafeUnwrap();
        await pool.query("UPDATE cortex_sandbox_leases SET last_used_at = now() - interval '1 hour' WHERE lease_id <> 'l-new'");

        expect((await deleteReleasedLeases(pool, ["l-kept"], 300_000))._unsafeUnwrap()).toBe(1);
        expect(
            (await allLeases(pool))
                ._unsafeUnwrap()
                .map((lease) => lease.leaseId)
                .sort(),
        ).toEqual(["l-kept", "l-new", "l-open"]);
        expect((await deleteReleasedLeases(pool, [], 300_000))._unsafeUnwrap()).toBe(1);
    });
});

describe("the leases of an owner", () => {
    it("gives each lease of the analysis, the released ones included, or each of one key", async () => {
        await request("l-1", "k1", { cpu: 1, memoryGb: 2 });
        await request("l-2", "k2", { cpu: 1, memoryGb: 2 });
        (await releaseLease(pool, "l-2"))._unsafeUnwrap();

        expect((await leasesOfOwner(pool, { analysisId: "a1" }))._unsafeUnwrap().sort((a, b) => a.leaseId.localeCompare(b.leaseId))).toEqual([
            { leaseId: "l-1", state: "requested" },
            { leaseId: "l-2", state: "released" },
        ]);
        expect((await leasesOfOwner(pool, { analysisId: "a1" }, "k2"))._unsafeUnwrap()).toEqual([{ leaseId: "l-2", state: "released" }]);
        expect((await leasesOfOwner(pool, { analysisId: "a2" }))._unsafeUnwrap()).toEqual([]);
    });

    it("gives only the leases of the index root, the released ones included, or each of one key", async () => {
        const requestOfIndexRoot = async (leaseId: string, leaseKey: string, indexRootId: string): Promise<void> => {
            (
                await requestLease(pool, {
                    indexRootId,
                    rootPath: `/srv/index-roots/${indexRootId}/profile`,
                    leaseId,
                    leaseKey,
                    ownerWorkflowId: leaseKey,
                    workKind: "profile",
                    workId: leaseKey,
                    requested: { cpu: 1, memoryGb: 2 },
                })
            )._unsafeUnwrap();
        };
        await requestOfIndexRoot("l-1", "k1", "src-1");
        await requestOfIndexRoot("l-2", "k2", "src-1");
        await requestOfIndexRoot("l-3", "k3", "src-2");
        await request("l-4", "k4", { cpu: 1, memoryGb: 2 });
        (await releaseLease(pool, "l-2"))._unsafeUnwrap();

        expect((await leasesOfOwner(pool, { indexRootId: "src-1" }))._unsafeUnwrap().sort((a, b) => a.leaseId.localeCompare(b.leaseId))).toEqual([
            { leaseId: "l-1", state: "requested" },
            { leaseId: "l-2", state: "released" },
        ]);
        expect((await leasesOfOwner(pool, { indexRootId: "src-1" }, "k2"))._unsafeUnwrap()).toEqual([{ leaseId: "l-2", state: "released" }]);
        expect((await leasesOfOwner(pool, { indexRootId: "src-1" }, "k4"))._unsafeUnwrap()).toEqual([]);
        expect((await leasesOfOwner(pool, { indexRootId: "a1" }))._unsafeUnwrap()).toEqual([]);
    });
});

describe("the leases of an index root", () => {
    const INDEX_ROOT_PATH = "/srv/inflexa/index-roots/src-1/profile";

    async function requestOfIndexRoot(leaseId: string, rootPath: string): Promise<void> {
        (
            await requestLease(pool, {
                indexRootId: "src-1",
                rootPath,
                leaseId,
                leaseKey: leaseId,
                ownerWorkflowId: "profile-src",
                workKind: "profile",
                workId: "profile-src",
                requested: { cpu: 1, memoryGb: 2 },
            })
        )._unsafeUnwrap();
    }

    it("writes and reads a lease of an index root with its root, and the sweep of the reconciler reads it with the leases of analyses", async () => {
        await requestOfIndexRoot("lw-src", INDEX_ROOT_PATH);
        await request("lw-analysis", "k-analysis", { cpu: 1, memoryGb: 2 });

        expect((await readLease(pool, "lw-src"))._unsafeUnwrap()).toMatchObject({ indexRootId: "src-1", rootPath: INDEX_ROOT_PATH, workKind: "profile" });
        expect((await readLease(pool, "lw-src"))._unsafeUnwrap()?.analysisId).toBeUndefined();
        const all = (await allLeases(pool))._unsafeUnwrap();
        expect(all.map((lease) => [lease.leaseId, lease.analysisId ?? lease.indexRootId]).sort()).toEqual([
            ["lw-analysis", "a1"],
            ["lw-src", "src-1"],
        ]);
    });

    it("takes a root with any name above profile", async () => {
        await requestOfIndexRoot("lw-1", "/profile");
        await requestOfIndexRoot("lw-2", "/data/tenant 7/src-1/profile");

        expect((await allLeases(pool))._unsafeUnwrap()).toHaveLength(2);
    });

    it.each([["/srv/src-1/files"], ["/srv/src-1/profile/"], ["/srv/src-1/profiles"]])("refuses the root %p", async (rootPath) => {
        const requested = await requestLease(pool, {
            indexRootId: "src-1",
            rootPath,
            leaseId: "lw-bad",
            leaseKey: "k-bad",
            ownerWorkflowId: "o",
            workKind: "profile",
            workId: "w",
            requested: { cpu: 1, memoryGb: 2 },
        });
        expect(requested._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_sandbox_leases_root_path_check" });
    });

    it("refuses a row with no owner, a row with two owners, an index root row with no root, an analysis row with a root, and a reserved index root id", async () => {
        const insert = (owner: string): Promise<unknown> =>
            pool.query(
                `INSERT INTO cortex_sandbox_leases (lease_id, lease_key, analysis_id, index_root_id, root_path, owner_workflow_id, work_kind, work_id, requested, state)
                 VALUES ('lw-x', 'k-x', ${owner}, 'o', 'profile', 'w', '{"cpu":1,"memoryGb":2}', 'requested')`,
            );
        await expect(insert("NULL, NULL, NULL")).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_owner_check" });
        await expect(insert(`'a1', 'src-1', '${INDEX_ROOT_PATH}'`)).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_owner_check" });
        await expect(insert("NULL, 'src-1', NULL")).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_root_path_check" });
        await expect(insert(`'a1', NULL, '${INDEX_ROOT_PATH}'`)).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_root_path_check" });
        await expect(insert(`NULL, 'project', '${INDEX_ROOT_PATH}'`)).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_index_root_id_check" });
    });

    it("keeps each row of an earlier release valid: the row of an analysis satisfies each check", async () => {
        await pool.query(
            `INSERT INTO cortex_sandbox_leases (lease_id, lease_key, analysis_id, owner_workflow_id, work_kind, work_id, requested, state)
             VALUES ('lw-old', 'k-old', 'a1', 'o', 'run', 'w', '{"cpu":1,"memoryGb":2}', 'released')`,
        );

        for (const constraint of ["owner", "index_root_id", "root_path"]) {
            await pool.query(`ALTER TABLE cortex_sandbox_leases VALIDATE CONSTRAINT cortex_sandbox_leases_${constraint}_check`);
        }
        expect((await readLease(pool, "lw-old"))._unsafeUnwrap()).toMatchObject({ analysisId: "a1", state: "released" });
    });
});
