/**
 * The sandbox reconciler (sandbox-leases spec): one sweep each minute over the machines of the backend and the rows of
 * the leases.
 *
 * - A machine is current when its lease is `granted` and the row has its name. Each other machine of a known lease goes.
 *   The sweep reads the machines before the rows, and no name comes back, thus it never removes a machine that starts.
 * - A lease whose owner ended gets a release, and a lease that no exec used for the idle period gets a tick.
 * - The row of a released lease goes when the backend has no machine of the lease.
 *
 * `reconcileOnce` takes its effects as parameters, thus a test drives it without a DBOS runtime.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";

import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { untracedWorkflow } from "../lib/otel-spans.js";
import { unwrapOrThrow } from "../lib/result.js";
import { scheduleWorkflow } from "../runtime/dbos.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import type { Querier } from "../state/db.js";
import { allLeases, deleteReleasedLeases, type LeaseRecord } from "../state/sandbox-leases.js";
import type { SandboxClient } from "./client.js";
import type { ManagedSandbox } from "./types.js";

const RECONCILER_CRON = "0 * * * * *";
const RECONCILER_WORKFLOW = "sandbox-reconciler";
const DEFAULT_GRACE_MS = 10 * 60_000;

/** A released row stays for this time, thus the list of a sweep is newer than the last start of a machine of the lease. */
const RELEASED_ROW_MS = 5 * 60_000;

export type ReconcilerDeps = {
    readonly pool: Querier;
    readonly sandboxClient: Pick<SandboxClient, "listManagedSandboxes" | "teardownById" | "isAliveById">;
    readonly idlePeriodMs: number;
    /** The workflows of the given ids that still run. */
    readonly running: (workflowIds: readonly string[]) => Promise<ReadonlySet<string>>;
    /** Cancel each start of a machine of the leases that did not end, thus their releases can run. */
    readonly cancelStarts: (leases: readonly LeaseRecord[]) => Promise<void>;
    /** Put the release of a lease into its mailbox. */
    readonly release: (lease: LeaseRecord) => Promise<void>;
    /** Put the test for idleness of a lease into its mailbox. */
    readonly tick: (lease: LeaseRecord) => Promise<void>;
    /** The age from which a machine with no lease row is probed. */
    readonly graceMs?: number;
    /** Wall-clock ms; injected for tests. */
    readonly nowMs?: () => number;
    readonly logger?: Logger;
};

export type ReconcileSummary = {
    readonly managedCount: number;
    readonly removedCount: number;
    /** Machines past the grace with no lease row, but which are alive. A non-zero value is a reported leak. */
    readonly liveUnattributed: number;
    readonly leasesEnded: number;
};

type MachineFate = "leave" | "remove" | "leaked";

/** One sweep. A failure on one machine or one lease is logged and skipped, and the next sweep tries again. */
export async function reconcileOnce(deps: ReconcilerDeps): Promise<ReconcileSummary> {
    const logger = (deps.logger ?? createNoopLogger()).named("sandbox-reconciler");
    const nowMs = (deps.nowMs ?? Date.now)();
    const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
    const attempt = async (what: string, fields: Record<string, unknown>, run: () => Promise<void>): Promise<void> => {
        try {
            await run();
        } catch (failure) {
            logger.warn(`${what} failed — the next sweep tries again`, { ...fields, ...logger.errorFields(failure) });
        }
    };

    const machines = await deps.sandboxClient.listManagedSandboxes();
    const leases = unwrapOrThrow(await allLeases(deps.pool));
    const leaseOf = new Map(leases.map((lease) => [lease.leaseId, lease]));

    const fateOf = async (machine: ManagedSandbox): Promise<MachineFate> => {
        const lease = machine.leaseId === null ? undefined : leaseOf.get(machine.leaseId);
        if (lease !== undefined) return lease.state === "granted" && lease.sandboxId === machine.sandboxId ? "leave" : "remove";
        // Another host can own a machine with no row here, thus only a dead one goes.
        if (machine.createdAtMs !== null && nowMs - machine.createdAtMs < graceMs) return "leave";
        return (await deps.sandboxClient.isAliveById(machine.sandboxId)).alive ? "leaked" : "remove";
    };

    let removedCount = 0;
    let liveUnattributed = 0;
    for (const machine of machines) {
        await attempt("the sweep of a machine", { sandboxId: machine.sandboxId, leaseId: machine.leaseId }, async () => {
            const fate = await fateOf(machine);
            if (fate === "leaked") {
                logger.warn("a machine with no lease row is alive — left standing", { sandboxId: machine.sandboxId, leaseId: machine.leaseId });
                liveUnattributed++;
            }
            if (fate !== "remove") return;
            await deps.sandboxClient.teardownById(machine.sandboxId);
            removedCount++;
        });
    }

    const open = leases.filter((lease) => lease.state !== "released");
    const running = await deps.running([...new Set(open.map((lease) => lease.ownerWorkflowId))]);
    const ended = open.filter((lease) => !running.has(lease.ownerWorkflowId));
    await attempt("the cancel of the starts of the ended leases", { leases: ended.length }, () => deps.cancelStarts(ended));
    let leasesEnded = 0;
    for (const lease of ended) {
        await attempt("the release of a lease", { leaseId: lease.leaseId }, async () => {
            await deps.release(lease);
            leasesEnded++;
        });
    }
    for (const lease of open) {
        if (lease.state !== "granted" || lease.unusedMs <= deps.idlePeriodMs || !running.has(lease.ownerWorkflowId)) continue;
        await attempt("the tick of a lease", { leaseId: lease.leaseId }, () => deps.tick(lease));
    }

    const withMachine = machines.flatMap((machine) => machine.leaseId ?? []);
    unwrapOrThrow(await deleteReleasedLeases(deps.pool, withMachine, RELEASED_ROW_MS));

    const summary: ReconcileSummary = { managedCount: machines.length, removedCount, liveUnattributed, leasesEnded };
    logger.info("sweep completed", { ...summary });
    return summary;
}

/** Register the scheduled reconciler: one workflow, whose whole sweep is one step. */
export function registerSandboxReconciler(deps: Omit<ReconcilerDeps, "running" | "nowMs">): void {
    const running = async (workflowIds: readonly string[]): Promise<ReadonlySet<string>> => {
        if (workflowIds.length === 0) return new Set();
        const active = await DBOS.listWorkflows({
            workflowIDs: [...workflowIds],
            status: ACTIVE_STATUSES,
            loadInput: false,
            loadOutput: false,
        });
        return new Set(active.map((workflow) => workflow.workflowID));
    };
    const reconciler = DBOS.registerWorkflow(
        async () => {
            // One step for the whole sweep: the lists are live state, and they set how many operations run. In the body
            // each operation takes a function id, thus a different list on a replay would diverge.
            await DBOS.runStep(() => reconcileOnce({ ...deps, running }), { name: "sandbox-reconciler-sweep" });
        },
        { name: RECONCILER_WORKFLOW },
    );
    untracedWorkflow(RECONCILER_WORKFLOW);
    scheduleWorkflow({ scheduleName: RECONCILER_WORKFLOW, workflowFn: reconciler, schedule: RECONCILER_CRON });
}
