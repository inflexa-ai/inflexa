/**
 * The rows of `cortex_sandbox_leases`: one row for each request of a lease. The sandbox module and the purge write
 * them, and the reconciler reads them. A released row never starts again.
 *
 * The grant is the one place that compares a request against the budget. It runs under one transaction-scoped
 * advisory lock, thus two grants never read the same free capacity.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { ResourceSpecSchema, type MachineBudget, type ResourceSpec } from "../config/resource-limits.js";
import type { WorkKind } from "../contracts/chat-parts.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";
import { PersistedSandboxRefSchema, type PersistedSandboxRef } from "./schema.js";

/**
 * `idle`: the idle removal took the machine of a granted lease. An idle lease holds no capacity and has no place in
 * the queue. Its next exec moves it back to `requested` with its first request time, thus it goes to the front.
 */
export type LeaseState = "requested" | "granted" | "idle" | "released";

/**
 * The owner of a lease: an analysis, or an index root whose profile holds the lease. A lease of an index root records the host
 * root of the profile tree of the index root, `{root of the index root}/profile`, because the module removes the exec records
 * of the lease from it with no session.
 */
export type LeaseOwner =
    | { readonly analysisId: string; readonly indexRootId?: undefined; readonly rootPath?: undefined }
    | { readonly indexRootId: string; readonly rootPath: string; readonly analysisId?: undefined };

/** A lease, as its row records it. */
export type LeaseRecord = LeaseOwner & {
    /**
     * `{owner}:{leaseKey}:{uuid}`, which the caller makes. The last part is random and no machine receives the id, thus
     * a command cannot derive a later exec id.
     */
    readonly leaseId: string;
    readonly leaseKey: string;
    readonly ownerWorkflowId: string;
    readonly workKind: WorkKind;
    readonly workId: string;
    readonly requested: ResourceSpec;
    readonly granted?: ResourceSpec;
    readonly state: LeaseState;
    /** The name of the current or the last machine. It is in the row before the spawn, thus it can name a machine that does not exist. */
    readonly sandboxId?: string;
    readonly machine?: PersistedSandboxRef;
};

/** What a request writes. The row starts in `requested`, and the time of the insert orders the queue. */
export type LeaseRequest = LeaseOwner & {
    readonly leaseId: string;
    readonly leaseKey: string;
    readonly ownerWorkflowId: string;
    readonly workKind: WorkKind;
    readonly workId: string;
    readonly requested: ResourceSpec;
};

const LeaseRowSchema = z.object({
    lease_id: z.string(),
    lease_key: z.string(),
    analysis_id: z.string().nullable(),
    index_root_id: z.string().nullable(),
    root_path: z.string().nullable(),
    owner_workflow_id: z.string(),
    work_kind: z.enum(["turn", "run", "profile"]),
    work_id: z.string(),
    requested: ResourceSpecSchema,
    granted: ResourceSpecSchema.nullable(),
    state: z.enum(["requested", "granted", "idle", "released"]),
    sandbox_id: z.string().nullable(),
    machine: PersistedSandboxRefSchema.nullable(),
});

const COLUMNS =
    "lease_id, lease_key, analysis_id, index_root_id, root_path, owner_workflow_id, work_kind, work_id, requested, granted, state, sandbox_id, machine";

/** The one key of the advisory lock of the grant. Any constant works; it only has to be the same for each grant. */
const GRANT_LOCK_KEY = 74_210_031;

/** The owner of a row. The checks of the table give each row one owner, and an index root row its root. */
function ownerOf(row: z.infer<typeof LeaseRowSchema>): LeaseOwner {
    if (row.analysis_id !== null) return { analysisId: row.analysis_id };
    if (row.index_root_id !== null && row.root_path !== null) return { indexRootId: row.index_root_id, rootPath: row.root_path };
    throw new Error(`the lease ${row.lease_id} names no analysis and no index root with its root`);
}

function recordOf(row: unknown): LeaseRecord {
    const parsed = LeaseRowSchema.parse(row);
    return {
        ...ownerOf(parsed),
        leaseId: parsed.lease_id,
        leaseKey: parsed.lease_key,
        ownerWorkflowId: parsed.owner_workflow_id,
        workKind: parsed.work_kind,
        workId: parsed.work_id,
        requested: parsed.requested,
        granted: parsed.granted ?? undefined,
        state: parsed.state,
        sandboxId: parsed.sandbox_id ?? undefined,
        machine: parsed.machine ?? undefined,
    };
}

/**
 * Write the request of a lease as a new row. A key that holds a lease takes no second one: the insert then writes
 * nothing, and the caller reads the active lease.
 */
export function requestLease(pool: Querier, request: LeaseRequest): ResultAsync<void, DbError> {
    return tryMutation("sandboxLeases.request", async () => {
        await pool.query({
            text: `INSERT INTO cortex_sandbox_leases
                (lease_id, lease_key, analysis_id, index_root_id, root_path, owner_workflow_id, work_kind, work_id, requested, state)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'requested')
                ON CONFLICT (lease_key) WHERE state <> 'released' DO NOTHING`,
            values: [
                request.leaseId,
                request.leaseKey,
                request.analysisId ?? null,
                request.indexRootId ?? null,
                request.rootPath ?? null,
                request.ownerWorkflowId,
                request.workKind,
                request.workId,
                JSON.stringify(request.requested),
            ],
        });
    });
}

/** The lease of the key that is not released, or `undefined`. */
export function activeLease(pool: Querier, leaseKey: string): ResultAsync<LeaseRecord | undefined, DbError> {
    return tryQuery("sandboxLeases.active", async () => {
        const { rows } = await pool.query({
            text: `SELECT ${COLUMNS} FROM cortex_sandbox_leases WHERE lease_key = $1 AND state <> 'released'`,
            values: [leaseKey],
        });
        return rows.length === 0 ? undefined : recordOf(rows[0]);
    });
}

export function readLease(pool: Querier, leaseId: string): ResultAsync<LeaseRecord | undefined, DbError> {
    return tryQuery("sandboxLeases.read", async () => {
        const { rows } = await pool.query({
            text: `SELECT ${COLUMNS} FROM cortex_sandbox_leases WHERE lease_id = $1`,
            values: [leaseId],
        });
        return rows.length === 0 ? undefined : recordOf(rows[0]);
    });
}

export type GrantOutcome = { readonly kind: "granted"; readonly size: ResourceSpec } | { readonly kind: "waiting" } | { readonly kind: "released" };

function fits(budget: MachineBudget, held: { cpu: number; memoryGb: number }, request: ResourceSpec): boolean {
    return held.cpu + request.cpu <= budget.cpu && held.memoryGb + request.memoryGb <= budget.memoryGb;
}

function grantIn(client: TransactionQuerier, leaseId: string, budget: MachineBudget | undefined): ResultAsync<GrantOutcome, DbError> {
    return tryMutation("sandboxLeases.grant", async (): Promise<GrantOutcome> => {
        await client.query({ text: "SELECT pg_advisory_xact_lock($1)", values: [GRANT_LOCK_KEY] });
        // A release takes no advisory lock. The row lock keeps a release from landing between this read and the grant.
        const own = await client.query({ text: `SELECT ${COLUMNS} FROM cortex_sandbox_leases WHERE lease_id = $1 FOR UPDATE`, values: [leaseId] });
        const lease = own.rows.length === 0 ? undefined : recordOf(own.rows[0]);
        if (lease === undefined || lease.state === "released") return { kind: "released" };
        if (lease.state === "granted") return { kind: "granted", size: lease.granted ?? lease.requested };
        // An idle lease asks for no grant until its next exec moves it to `requested`.
        if (lease.state === "idle") return { kind: "waiting" };
        if (budget !== undefined) {
            // The strict order of the requests: only the oldest waiting request can take a grant.
            const head = await client.query<{ lease_id: string }>(
                `SELECT lease_id FROM cortex_sandbox_leases WHERE state = 'requested' ORDER BY requested_at, lease_id LIMIT 1`,
            );
            if (head.rows[0]?.lease_id !== leaseId) return { kind: "waiting" };
            const sums = await client.query<{ cpu: string | null; memory_gb: string | null }>(
                `SELECT sum((granted->>'cpu')::numeric) AS cpu, sum((granted->>'memoryGb')::numeric) AS memory_gb
                 FROM cortex_sandbox_leases WHERE state = 'granted'`,
            );
            const held = { cpu: Number(sums.rows[0]?.cpu ?? 0), memoryGb: Number(sums.rows[0]?.memory_gb ?? 0) };
            if (!fits(budget, held, lease.requested)) return { kind: "waiting" };
        }
        await client.query({
            text: `UPDATE cortex_sandbox_leases SET state = 'granted', granted = requested, last_used_at = now() WHERE lease_id = $1`,
            values: [leaseId],
        });
        return { kind: "granted", size: lease.requested };
    });
}

/** Grant the lease when it is the oldest waiting request and it fits the budget. With no budget, grant at once. */
export function tryGrant(pool: Connectable, leaseId: string, budget: MachineBudget | undefined): ResultAsync<GrantOutcome, DbError> {
    return withTransaction(pool, "sandboxLeases.tryGrant", (client) => grantIn(client, leaseId, budget));
}

/**
 * Write the name of the next machine of a granted lease, before its spawn, and drop the machine of the row. Gives
 * `false` when the lease is not granted.
 */
export function nameMachine(pool: Querier, leaseId: string, sandboxId: string): ResultAsync<boolean, DbError> {
    return tryMutation("sandboxLeases.nameMachine", async () => {
        const { rowCount } = await pool.query({
            text: `UPDATE cortex_sandbox_leases SET sandbox_id = $2, machine = NULL WHERE lease_id = $1 AND state = 'granted'`,
            values: [leaseId, sandboxId],
        });
        return (rowCount ?? 0) > 0;
    });
}

/**
 * Record the spawned machine of a granted lease, and give `true` when the row took it. A lease that is not granted, or
 * a row that names a different machine, records nothing and gives `false`: a purge can release the row while the machine
 * starts, and then no row holds that machine.
 */
export function setMachine(pool: Querier, leaseId: string, machine: PersistedSandboxRef): ResultAsync<boolean, DbError> {
    return tryMutation("sandboxLeases.setMachine", async () => {
        const { rowCount } = await pool.query({
            text: `UPDATE cortex_sandbox_leases SET machine = $3::jsonb, last_used_at = now()
                   WHERE lease_id = $1 AND state = 'granted' AND sandbox_id = $2`,
            values: [leaseId, machine.sandboxId, JSON.stringify(machine)],
        });
        return (rowCount ?? 0) > 0;
    });
}

/**
 * Clear a lost machine. A row that names a different machine keeps its machine, thus a late report of an old death
 * clears nothing. The name stays, thus the next start removes the lost machine.
 */
export function clearMachine(pool: Querier, leaseId: string, sandboxId: string): ResultAsync<boolean, DbError> {
    return tryMutation("sandboxLeases.clearMachine", async () => {
        const { rowCount } = await pool.query({
            text: `UPDATE cortex_sandbox_leases SET machine = NULL WHERE lease_id = $1 AND sandbox_id = $2 AND machine IS NOT NULL`,
            values: [leaseId, sandboxId],
        });
        return (rowCount ?? 0) > 0;
    });
}

/**
 * Move a granted lease that no exec used for `idleMs` to `idle`, with no machine. An idle lease is not in the capacity
 * sum, thus a paused consumer holds no capacity, and neither does a dead machine. An exec writes `last_used_at` before
 * it submits, and the update reads it again under the row lock, thus an exec that starts keeps its machine.
 */
export function clearIdleMachine(pool: Querier, leaseId: string, idleMs: number): ResultAsync<boolean, DbError> {
    return tryMutation("sandboxLeases.clearIdleMachine", async () => {
        const { rowCount } = await pool.query({
            text: `UPDATE cortex_sandbox_leases SET machine = NULL, state = 'idle'
                   WHERE lease_id = $1 AND state = 'granted' AND last_used_at < now() - make_interval(secs => $2::double precision / 1000)`,
            values: [leaseId, idleMs],
        });
        return (rowCount ?? 0) > 0;
    });
}

/**
 * Move an idle lease back to `requested` for its next exec. The row keeps its first request time, thus it goes to the
 * front of the queue. Gives `false` when the lease is not idle.
 */
export function wakeIdleLease(pool: Querier, leaseId: string): ResultAsync<boolean, DbError> {
    return tryMutation("sandboxLeases.wakeIdle", async () => {
        const { rowCount } = await pool.query({
            text: `UPDATE cortex_sandbox_leases SET state = 'requested', last_used_at = now() WHERE lease_id = $1 AND state = 'idle'`,
            values: [leaseId],
        });
        return (rowCount ?? 0) > 0;
    });
}

/** Mark the lease used now, and give its machine. A lease that is not granted gives `undefined`. */
export function touchLease(pool: Querier, leaseId: string): ResultAsync<{ readonly machine?: PersistedSandboxRef } | undefined, DbError> {
    return tryMutation("sandboxLeases.touch", async () => {
        const { rows } = await pool.query({
            text: `UPDATE cortex_sandbox_leases SET last_used_at = now() WHERE lease_id = $1 AND state = 'granted' RETURNING machine`,
            values: [leaseId],
        });
        if (rows.length === 0) return undefined;
        const { machine } = z.object({ machine: PersistedSandboxRefSchema.nullable() }).parse(rows[0]);
        return { machine: machine ?? undefined };
    });
}

/** Mark the lease released. A second release changes nothing. */
export function releaseLease(pool: Querier, leaseId: string): ResultAsync<void, DbError> {
    return tryMutation("sandboxLeases.release", async () => {
        await pool.query({
            text: `UPDATE cortex_sandbox_leases SET state = 'released', machine = NULL, last_used_at = now() WHERE lease_id = $1 AND state <> 'released'`,
            values: [leaseId],
        });
    });
}

/**
 * The name of each machine that a lease of the key had, the released rows included. A start removes these machines
 * first, because the teardown of one can have failed, and two machines must not share the files of a key.
 */
export function machineNamesOfKey(pool: Querier, leaseKey: string): ResultAsync<string[], DbError> {
    return tryQuery("sandboxLeases.machineNamesOfKey", async () => {
        const { rows } = await pool.query({
            text: `SELECT sandbox_id FROM cortex_sandbox_leases WHERE lease_key = $1 AND sandbox_id IS NOT NULL`,
            values: [leaseKey],
        });
        return rows.map((row) => z.object({ sandbox_id: z.string() }).parse(row).sandbox_id);
    });
}

/** Each lease of the given owner workflows that is not released. */
export function leasesOwnedBy(pool: Querier, ownerWorkflowIds: readonly string[]): ResultAsync<LeaseRecord[], DbError> {
    return tryQuery("sandboxLeases.ownedBy", async () => {
        const { rows } = await pool.query({
            text: `SELECT ${COLUMNS} FROM cortex_sandbox_leases WHERE owner_workflow_id = ANY($1::text[]) AND state <> 'released'`,
            values: [[...ownerWorkflowIds]],
        });
        return rows.map(recordOf);
    });
}

/** Each lease, for the sweep of the reconciler. `unusedMs` is the time since its last use, on the database clock. */
export function allLeases(pool: Querier): ResultAsync<(LeaseRecord & { readonly unusedMs: number })[], DbError> {
    return tryQuery("sandboxLeases.all", async () => {
        const { rows } = await pool.query(
            `SELECT ${COLUMNS}, (extract(epoch FROM now() - last_used_at) * 1000)::double precision AS unused_ms FROM cortex_sandbox_leases`,
        );
        return rows.map((row) => ({ ...recordOf(row), unusedMs: z.object({ unused_ms: z.number() }).parse(row).unused_ms }));
    });
}

/** Delete each released row that is older than `olderThanMs` and not in `keep`. Gives the count. */
export function deleteReleasedLeases(pool: Querier, keep: readonly string[], olderThanMs: number): ResultAsync<number, DbError> {
    return tryMutation("sandboxLeases.deleteReleased", async () => {
        const { rowCount } = await pool.query({
            text: `DELETE FROM cortex_sandbox_leases
                   WHERE state = 'released' AND lease_id <> ALL($1::text[]) AND last_used_at < now() - make_interval(secs => $2::double precision / 1000)`,
            values: [[...keep], olderThanMs],
        });
        return rowCount ?? 0;
    });
}

/** The id of the owner of a lease. */
export type LeaseOwnerId =
    | { readonly analysisId: string; readonly indexRootId?: undefined }
    | { readonly indexRootId: string; readonly analysisId?: undefined };

/** Each lease of an owner, or each of one key of it. The released rows are included. */
export function leasesOfOwner(pool: Querier, owner: LeaseOwnerId, leaseKey?: string): ResultAsync<{ leaseId: string; state: LeaseState }[], DbError> {
    return tryQuery("sandboxLeases.ofOwner", async () => {
        const [column, id] = owner.analysisId !== undefined ? ["analysis_id", owner.analysisId] : ["index_root_id", owner.indexRootId];
        const { rows } = await pool.query({
            text: `SELECT lease_id, state FROM cortex_sandbox_leases WHERE ${column} = $1 AND ($2::text IS NULL OR lease_key = $2)`,
            values: [id, leaseKey ?? null],
        });
        const shape = LeaseRowSchema.pick({ lease_id: true, state: true });
        return rows.map((row) => {
            const { lease_id, state } = shape.parse(row);
            return { leaseId: lease_id, state };
        });
    });
}
