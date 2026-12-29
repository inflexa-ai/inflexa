/**
 * `bootHarness` — the harness-owned boot sequence.
 *
 * `assembleCoreRuntime` stays sync and pure (it is the register-before-launch
 * cohort SOT, driven by tests outside a workflow). `bootHarness` wraps it with
 * the ordered, effectful boot steps every host must run in the same order, and
 * returns a `shutdown` handle the embedder wires to its process signals. The
 * ordering is load-bearing and runs cheapest-failure-first:
 *
 *   1. `initTelemetry()` — before any tracer/meter is read. Injected; defaults
 *      to a no-op so a library host never acquires process-wide telemetry (or a
 *      console banner) it did not ask for. An embedder that wants harness OTel
 *      passes `initOtel` / `shutdownOtel` here.
 *   2. `assertPoolOnDbosDatabase(...)` — refuses a pool on a different database than DBOS, because a run and its
 *      workflow commit in one transaction. It comes before the migrations, thus a wrong database stays unchanged.
 *      `initCortexState(pool, logger)` then applies the pending schema migrations.
 *      App tables must exist before launch; recovery queries them on the first step.
 *   3. `assertConnectionBudget(...)` — needs the live pool; gates launch so a
 *      misconfigured pool fails loudly at boot, not under load.
 *   4. `assembleCoreRuntime(core)` — registers the durable-workflow cohort and
 *      builds the conversation agent (register-before-launch invariant). It gets the recorder of the provenance log, thus a
 *      run that the launch of DBOS recovers can keep its facts.
 *   5. `beforeLaunch()` — embedder hook for host-specific pre-launch work that
 *      must attach before DBOS launch re-emits events (scheduled sweeps, an
 *      legacy-workflow reap, an agent-switch install). Runs after registration
 *      so it may close over the registered callables.
 *   6. `launchDbos(...)` — the last registration-dependent step. The recorder of the provenance log starts after it. At the
 *      shutdown it stops after the drain of the background calls, which report facts, and before the pool ends.
 *
 * No step reads the agent catalog or checks a skill: a defect of the built-in content fails a CI test, and the
 * content of a host never stops the boot. The citation resolver reads its two keys from the catalog one time here.
 *
 * No step reads or rewrites stored conversation display. A boot that validated
 * every `messages` row is what let a single retired part key fail startup for a
 * whole deployment; the read tolerates such a row by itself now
 * (`parseStoredDisplayEnvelope`), which is where a per-row concern belongs.
 *
 * Boot-step errors PROPAGATE (the embedder's composition root catches them and
 * releases whatever it acquired). Only `shutdown` swallows per-step failures —
 * once shutdown starts, exiting takes precedence (see `runShutdownSequence`).
 */

import { setTimeout as sleep } from "node:timers/promises";

import type { Pool } from "pg";

import type { Querier } from "../state/db.js";
import type { Logger } from "../lib/logger.js";
import { listenToSessions } from "../lib/storage.js";
import { createProvRecorder, type ProvenanceLogOpts } from "../provenance/recorder.js";
import { initCortexState } from "../state/init.js";
import { assembleCoreRuntime, type CoreRuntime, type CoreRuntimeDeps } from "./assemble.js";
import { assertConnectionBudget, type ConnectionBudgetConfig } from "./connection-budget.js";
import { assertPoolOnDbosDatabase, launchDbos, shutdownDbos, type DbosConfig } from "./dbos.js";
import { markDraining } from "./lifecycle.js";
import { runShutdownSequence } from "./shutdown.js";
import { DEFAULT_CALL_LEASE_MS } from "../background/call-rows.js";

/** The drain period of the background calls at shutdown, when the host sets none. Kubernetes gives 30 s of grace by default. */
const DEFAULT_BACKGROUND_DRAIN_MS = 20_000;

const noop = (): void => {};
const noopAsync = (): Promise<void> => Promise.resolve();

export type BootHarnessDeps = {
    /** Everything `assembleCoreRuntime` needs (workflow + conversation deps, resource policy). */
    readonly core: CoreRuntimeDeps;
    /** The ledger pool — used for state init, the connection-budget guard, and closed on shutdown. */
    readonly pool: Querier & Pick<Pool, "connect" | "end" | "on" | "options">;
    /** DBOS launch config (carries the stable `executorId`). */
    readonly dbos: DbosConfig;
    /** Connection-budget guard config. */
    readonly connectionBudget: ConnectionBudgetConfig;
    readonly logger: Logger;
    /** The provenance log of the host. Absent: the harness keeps no fact and sends nothing. */
    readonly provenanceLog?: ProvenanceLogOpts;
    /** The owner of a thread that no source names, for a host with one person. Absent: such a thread stops the boot. */
    readonly ownerOfOwnerlessThreads?: string;
    /**
     * Host-specific work that must run AFTER workflow registration and BEFORE
     * DBOS launch (scheduled sweeps, legacy-row reap, agent-switch install). The
     * booted runtime is not returned until after launch, so this hook captures
     * whatever it needs from the embedder's own composition root.
     */
    readonly beforeLaunch?: () => void | Promise<void>;
    /** Telemetry init. Default no-op; pass `initOtel` to enable harness OTel. */
    readonly initTelemetry?: () => void;
    /** Shutdown-time telemetry flush. Default no-op; pass `shutdownOtel` to match. */
    readonly shutdownTelemetry?: () => Promise<void>;
    /**
     * How long the shutdown waits for the background calls of this process. The sweep of the next start marks the
     * rest `interrupted`. It must fit the grace period of the process manager. Absent: 20 s.
     */
    readonly backgroundDrainMs?: number;
    /** The interval of the sweep of the background calls whose lease expired. Absent: the lease of a call. */
    readonly backgroundSweepMs?: number;
    /** HTTP drain at shutdown. Default no-op — a library host owns no server. */
    readonly closeHttpServer?: () => Promise<void>;
    /** Logger flush at shutdown. Default no-op. */
    readonly flushLogger?: () => Promise<void>;
    /** Process exit at shutdown. Default no-op — the embedder owns process lifecycle. */
    readonly exit?: (code: number) => void;
};

export type BootedHarness = {
    readonly runtime: CoreRuntime;
    /** Runs the graceful-shutdown sequence in durability order. Wire to SIGTERM/SIGINT. */
    readonly shutdown: (signal: string) => Promise<void>;
};

export async function bootHarness(deps: BootHarnessDeps): Promise<BootedHarness> {
    const { pool, logger } = deps;

    listenToSessions(pool);
    (deps.initTelemetry ?? noop)();

    await assertPoolOnDbosDatabase({ pool, config: deps.dbos });
    await initCortexState(pool, logger, { ownerOfOwnerlessThreads: deps.ownerOfOwnerlessThreads });
    await assertConnectionBudget({ pool, logger, config: deps.connectionBudget });

    const recorder = deps.provenanceLog && createProvRecorder({ pool, logger, log: deps.provenanceLog });
    const runtime = assembleCoreRuntime(deps.core, recorder);

    await deps.beforeLaunch?.();

    await launchDbos({ config: deps.dbos, logger });

    recorder?.start();

    const bootLog = logger.named("boot");

    // A call of an earlier incarnation of this executor has no process. A call of a process that never comes back
    // loses its lease, and the timer finds it.
    const interrupted = await runtime.backgroundCalls.sweep().catch((error: unknown) => {
        bootLog.warn("the sweep of the background calls failed", bootLog.errorFields(error));
        return 0;
    });
    if (interrupted > 0) bootLog.warn("interrupted the background calls of an earlier process", { calls: interrupted });
    // A crash between a claim and the start of its turn leaves items that wake with no turn, thus each such thread claims again.
    await runtime.backgroundCalls.wakeWaiting().catch((error: unknown) => bootLog.warn("the wake of the waiting threads failed", bootLog.errorFields(error)));
    const sweeps = new AbortController();
    const swept = (): boolean => sweeps.signal.aborted;
    void (async () => {
        while (!swept()) {
            await sleep(deps.backgroundSweepMs ?? DEFAULT_CALL_LEASE_MS, undefined, { signal: sweeps.signal, ref: false }).catch(() => undefined);
            if (swept()) return;
            // A sweep that throws must not end the loop: the next pass tries again.
            await runtime.backgroundCalls
                .sweep()
                .catch((error: unknown) => bootLog.warn("the sweep of the background calls failed", bootLog.errorFields(error)));
        }
    })();

    bootLog.info("harness booted", { executorId: deps.dbos.executorId });

    const shutdown = (signal: string): Promise<void> =>
        runShutdownSequence({
            signal,
            logger,
            markDraining,
            closeHttpServer: deps.closeHttpServer ?? noopAsync,
            shutdownDbos: () => shutdownDbos({ logger }),
            closePool: async () => {
                sweeps.abort();
                await runtime.backgroundCalls.drain(deps.backgroundDrainMs ?? DEFAULT_BACKGROUND_DRAIN_MS);
                await recorder?.stop();
                await runtime.closeMcpConnections();
                await runtime.closeSignals();
                await pool.end();
            },
            flushLogger: deps.flushLogger ?? noopAsync,
            shutdownOtel: deps.shutdownTelemetry ?? noopAsync,
            exit: deps.exit ?? noop,
        });

    return { runtime, shutdown };
}
