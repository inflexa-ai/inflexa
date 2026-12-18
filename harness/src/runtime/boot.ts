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
 *   2. `initCortexState(pool, logger)` — applies the pending schema migrations.
 *      App tables must exist before launch; recovery queries them on the first step.
 *   3. `assertConnectionBudget(...)` — needs the live pool; gates launch so a
 *      misconfigured pool fails loudly at boot, not under load.
 *   4. `assembleCoreRuntime(core)` — registers the durable-workflow cohort and
 *      builds the conversation agent (register-before-launch invariant).
 *   5. `beforeLaunch()` — embedder hook for host-specific pre-launch work that
 *      must attach before DBOS launch re-emits events (scheduled sweeps, an
 *      legacy-workflow reap, an agent-switch install). Runs after registration
 *      so it may close over the registered callables.
 *   6. `launchDbos(...)` — the last registration-dependent step.
 *   7. `resumePendingRunLaunches(...)` — resumes each `running` run whose post-authorization
 *      launch intent survived a host crash before `DBOS.startWorkflow` wrote its workflow row.
 *      Runs after launch and before orphan reconciliation; per-intent failures are logged and
 *      isolated so a corrupt intent cannot stop the boot.
 *   8. `reconcileOrphanedRuns(pool)` — fails each `running` run whose workflow never started
 *      and that holds no pending launch intent. It runs after launch and intent resumption, thus
 *      a workflow that recovery or intent resumption queued counts as started. A failure is logged
 *      and does not stop the boot, because the repair only frees the slot of a plan.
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
import { z } from "zod";

import { ScopeSchema } from "../auth/scope.js";
import { RunSetupSnapshotSchema } from "../catalog/snapshot.js";
import type { RunLauncher } from "../execution/run-launcher.js";
import type { Querier } from "../state/db.js";
import type { Logger } from "../lib/logger.js";
import { AnalysisStepSchema, ClaimViewSchema, RunnerBriefSchema } from "../schemas/workflow-state.js";
import { bindSessionEmit, type ProvenanceSeam } from "../provenance/seam.js";
import { initCortexState } from "../state/init.js";
import {
    DEFAULT_LAUNCH_INTENT_BATCH_LIMIT,
    claimPendingRunLaunchIntents,
    deleteRunLaunchIntent,
    failCorruptRunLaunchIntents,
    failExhaustedRunLaunchIntents,
    pruneResolvedRunLaunchIntents,
    reconcileOrphanedRuns,
    type PendingRunLaunchIntent,
} from "../state/runs.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../workflows/execute-analysis.js";
import { assembleCoreRuntime, type CoreRuntime, type CoreRuntimeDeps } from "./assemble.js";
import { assertConnectionBudget, type ConnectionBudgetConfig } from "./connection-budget.js";
import { launchDbos, shutdownDbos, type DbosConfig } from "./dbos.js";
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
    readonly pool: Querier & Pick<Pool, "connect" | "end" | "options">;
    /** DBOS launch config (carries the stable `executorId`). */
    readonly dbos: DbosConfig;
    /** Connection-budget guard config. */
    readonly connectionBudget: ConnectionBudgetConfig;
    readonly logger: Logger;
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

const PlanStepSchema = z.object({
    id: z.string(),
    depends_on: z.array(z.string()),
});

const RunSessionSchema = z.object({
    identity: z.object({ user: z.string(), org: z.string().default("") }),
    scope: ScopeSchema,
    provenance: z.object({ agentId: z.string(), callPath: z.array(z.string()) }),
    runFrame: z.object({ runId: z.string(), stepId: z.string().optional() }),
    // Opaque host auth capability carried untouched across durable serialization; never inspected by the harness.
    auth: z.record(z.string(), z.json()),
});

const ExecuteAnalysisInputSchema = z.object({
    analysisId: z.string(),
    planId: z.string(),
    planSummary: z.string(),
    steps: z.array(PlanStepSchema),
    threadId: z.string().nullable().optional(),
    planStepById: z.record(z.string(), AnalysisStepSchema),
    request: z.string().optional(),
    claims: z.array(ClaimViewSchema).optional(),
    agentByStepId: z.record(z.string(), z.string()),
    setup: RunSetupSnapshotSchema,
    synthesisEnabled: z.boolean().optional(),
    runMode: z.enum(["plan", "adhoc"]).optional(),
    runnerBrief: RunnerBriefSchema.optional(),
    runSession: RunSessionSchema,
}) satisfies z.ZodType<ExecuteAnalysisInput>;

const RunLaunchApprovalSchema = z.object({
    threadId: z.string(),
    approvedAtMs: z.number(),
    approvedBy: z.string(),
});

/** Options for {@link resumePendingRunLaunches}. */
export type ResumePendingRunLaunchesOpts = {
    /** Stable DBOS executor id of this host; own intents resume immediately, peer intents wait `graceMs`. */
    readonly executorId?: string;
    /** Optional host provenance sink for idempotently recovering persisted `approve-plan` events. */
    readonly provenance?: ProvenanceSeam;
    /** Maximum intents claimed per batch (defaults to {@link DEFAULT_LAUNCH_INTENT_BATCH_LIMIT}). */
    readonly batchLimit?: number;
    /** Grace window protecting peer executors' in-flight launches. */
    readonly graceMs?: number;
    /** Maximum claim attempts before an unlaunched intent is failed as exhausted. */
    readonly maxAttempts?: number;
    /** Maximum age of an unlaunched intent before it is failed as expired. */
    readonly expiryMs?: number;
    /** Reference timestamp (ms since epoch) for deterministic tests. */
    readonly now?: number;
};

/** Outcome of the boot-time pending launch-intent resumption pass. */
export type ResumePendingRunLaunchesOutcome = {
    readonly resumed: readonly string[];
    readonly failed: readonly string[];
    readonly pruned: number;
};

function emitRecoveredPlanApproval(
    provenance: ProvenanceSeam | undefined,
    logger: Logger,
    params: { analysisId: string; planId: string | null; runId: string; approvalJson: unknown },
): void {
    if (provenance === undefined || params.approvalJson === null || params.planId === null) return;
    const parsed = RunLaunchApprovalSchema.safeParse(params.approvalJson);
    if (!parsed.success) {
        logger.warn("skipping malformed persisted plan-approval metadata on launch intent", {
            runId: params.runId,
            issues: parsed.error.issues.map((i) => i.message),
        });
        return;
    }
    bindSessionEmit(
        provenance,
        logger,
    )({
        type: "approve-plan",
        analysisId: params.analysisId,
        threadId: parsed.data.threadId,
        planId: params.planId,
        runId: params.runId,
        atMs: parsed.data.approvedAtMs,
        approvedBy: parsed.data.approvedBy,
    });
}

/**
 * Resume each `running` run whose post-authorization launch intent survived a host crash before
 * `DBOS.startWorkflow` persisted its `dbos.workflow_status` row.
 *
 * Runs AFTER `launchDbos` and BEFORE `reconcileOrphanedRuns`. Never throws out of boot:
 * - Prunes terminal and already-launched intents in one statement (idempotently emitting persisted
 *   `approve-plan` provenance events for already-launched runs whose intent survived a crash).
 * - Fails exhausted (`attempts >= maxAttempts`) or expired (`age >= expiryMs`) intents atomically
 *   so a permanently unlaunchable intent can never wedge `idx_cortex_runs_active_plan`.
 * - Claims pending intents in bounded cursor-paginated batches using `FOR UPDATE OF li SKIP LOCKED`
 *   and peer-executor grace (`15s`), batch-fails corrupt intents in one statement, launches valid
 *   intents, and recovers any persisted `approve-plan` event.
 */
export async function resumePendingRunLaunches(
    pool: Querier,
    executeAnalysis: (input: ExecuteAnalysisInput) => Promise<ExecuteAnalysisResult>,
    runLauncher: RunLauncher,
    logger: Logger,
    opts: ResumePendingRunLaunchesOpts = {},
): Promise<ResumePendingRunLaunchesOutcome> {
    let pruned = 0;
    const resumed: string[] = [];
    const failed: string[] = [];

    (await pruneResolvedRunLaunchIntents(pool)).match(
        (rows) => {
            pruned += rows.length;
            for (const row of rows) {
                if (row.hasWorkflow && row.approvalJson !== null) {
                    emitRecoveredPlanApproval(opts.provenance, logger, {
                        analysisId: row.analysisId,
                        planId: row.planId,
                        runId: row.runId,
                        approvalJson: row.approvalJson,
                    });
                }
            }
        },
        (error) => logger.warn("failed to prune resolved run launch intents", logger.errorFields(error)),
    );

    (
        await failExhaustedRunLaunchIntents(pool, {
            now: opts.now,
            maxAttempts: opts.maxAttempts,
            expiryMs: opts.expiryMs,
        })
    ).match(
        (runIds) => {
            if (runIds.length > 0) {
                logger.warn("failed exhausted or expired run launch intents", { runIds });
                failed.push(...runIds);
            }
        },
        (error) => logger.warn("failed to expire exhausted run launch intents", logger.errorFields(error)),
    );

    const batchLimit = Math.max(1, Math.floor(opts.batchLimit ?? DEFAULT_LAUNCH_INTENT_BATCH_LIMIT));
    let after: { createdAt: string; runId: string } | undefined;

    for (;;) {
        const claimed = await claimPendingRunLaunchIntents(pool, {
            executorId: opts.executorId,
            now: opts.now,
            graceMs: opts.graceMs,
            maxAttempts: opts.maxAttempts,
            expiryMs: opts.expiryMs,
            limit: batchLimit,
            after,
        });
        if (claimed.isErr()) {
            logger.warn("failed to claim pending run launch intents", logger.errorFields(claimed.error));
            break;
        }
        const batch = claimed.value;
        if (batch.length === 0) break;
        const last = batch[batch.length - 1];
        if (last !== undefined) {
            after = { createdAt: last.createdAt, runId: last.runId };
        }

        const corruptIds: string[] = [];
        const valid: { readonly intent: PendingRunLaunchIntent; readonly input: ExecuteAnalysisInput }[] = [];
        for (const intent of batch) {
            const parsed = ExecuteAnalysisInputSchema.safeParse(intent.inputJson);
            if (!parsed.success || parsed.data.runSession.runFrame.runId !== intent.runId) {
                logger.error("corrupt run launch intent; queueing batch failure", {
                    runId: intent.runId,
                    issues: parsed.success ? ["runSession.runFrame.runId does not match intent.runId"] : parsed.error.issues.map((i) => i.message),
                });
                corruptIds.push(intent.runId);
            } else {
                valid.push({ intent, input: parsed.data });
            }
        }

        if (corruptIds.length > 0) {
            (await failCorruptRunLaunchIntents(pool, corruptIds, "corrupt run launch intent")).match(
                () => undefined,
                (error) => logger.warn("failed to batch-fail corrupt run launch intents", { runIds: corruptIds, ...logger.errorFields(error) }),
            );
            failed.push(...corruptIds);
        }

        for (const { intent, input } of valid) {
            try {
                await runLauncher.launch(executeAnalysis, { workflowId: intent.runId }, input);
                emitRecoveredPlanApproval(opts.provenance, logger, {
                    analysisId: input.analysisId,
                    planId: input.planId,
                    runId: intent.runId,
                    approvalJson: intent.approvalJson,
                });
                await deleteRunLaunchIntent(pool, intent.runId).match(
                    () => undefined,
                    (error) => logger.warn("failed to delete launch intent after boot resume", { runId: intent.runId, ...logger.errorFields(error) }),
                );
                resumed.push(intent.runId);
            } catch (cause) {
                logger.error("failed to resume pending run launch intent", { runId: intent.runId, attempts: intent.attempts, ...logger.errorFields(cause) });
                failed.push(intent.runId);
            }
        }

        if (batch.length < batchLimit) break;
    }

    if (resumed.length > 0) logger.info("resumed pending run launches", { runIds: resumed });
    return { resumed, failed, pruned };
}

export async function bootHarness(deps: BootHarnessDeps): Promise<BootedHarness> {
    const { pool, logger } = deps;

    (deps.initTelemetry ?? noop)();

    await initCortexState(pool, logger, { ownerOfOwnerlessThreads: deps.ownerOfOwnerlessThreads });
    await assertConnectionBudget({ pool, logger, config: deps.connectionBudget });

    const runtime = assembleCoreRuntime(deps.core);

    await deps.beforeLaunch?.();

    await launchDbos({ config: deps.dbos, logger });

    const bootLog = logger.named("boot");
    await resumePendingRunLaunches(pool, runtime.workflows.executeAnalysis, deps.core.conversation.runLauncher, bootLog, {
        executorId: deps.dbos.executorId,
        provenance: deps.core.provenance,
    });

    (await reconcileOrphanedRuns(pool)).match(
        (runIds) => {
            if (runIds.length > 0) bootLog.warn("failed the runs whose workflow never started", { runIds });
        },
        (error) => bootLog.warn("the repair of the orphaned runs failed", bootLog.errorFields(error)),
    );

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
