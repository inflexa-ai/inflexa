/**
 * DBOS test rig — composes the shared pgvector container from
 * `harness/src/__tests__/setup/postgres.ts` with a single, process-global
 * `DBOS.launch()`. Tests get a per-test cortex schema (search_path) and
 * unique workflow IDs from `nextWorkflowId`; the DBOS system tables
 * (workflow_status, operation_outputs, streams, notifications, etc.) live
 * in the shared `dbos` schema in the same database, and are partitioned
 * across tests via unique workflow IDs.
 *
 * Why one DBOS per process: `DBOS.launch()` is process-global state, and it
 * closes the registration of workflows. The simplest contract — and the one
 * that mirrors production — is to share one engine and let unique workflow
 * IDs provide cross-test isolation.
 *
 * Lifecycle:
 *
 *  - First `withDbos(testName)` in a `bun test` process:
 *      1. starts (or attaches to) the pgvector container via `getTestPool()`
 *      2. points `DB_PG_*` env vars at it and resets the env cache so
 *         `launchDbos()` builds its `systemDatabaseUrl` from the test DB
 *      3. calls the existing `launchDbos()`, and makes the polls of the engine
 *         short
 *      4. carves out a fresh per-test cortex schema via `withSchemaBesideEngine()`
 *      5. returns the per-test pool for explicit injection (`rig.pool`)
 *
 *  - Subsequent `withDbos` calls: reuse the same DBOS engine, return a
 *    fresh per-test schema + a unique-ID minter. A test file that shut the engine
 *    down to register its workflows gets it launched again.
 *
 *  - A process-exit hook calls `DBOS.shutdown()` so the removal of the
 *    container doesn't tear the DB out from under a still-running engine.
 *
 * The rig does NOT call `DBOS.shutdown` between tests, because each launch
 * costs time. A plain shutdown keeps each registration, and
 * `shutdown({ deregister: true })` would lose the ones of the harness.
 */

import { afterEach, beforeAll } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { DBOSExecutor } from "@dbos-inc/dbos-sdk/internal/dbos-executor";
import { SystemDatabase } from "@dbos-inc/dbos-sdk/internal/system_database";
import { INTERNAL_QUEUE_NAME } from "@dbos-inc/dbos-sdk/internal/utils";
import { registerInternalQueue, wfQueueRunner } from "@dbos-inc/dbos-sdk/internal/wfqueue";
import { setTimeout as sleep } from "node:timers/promises";
import { silentLogger } from "./logger.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

import { getTestPool, withSchemaBesideEngine } from "./postgres.js";
import { launchDbos, shutdownDbos } from "../../runtime/dbos.js";

/**
 * A registered workflow with no body, for a test that only needs a workflow function, for example as the target of a
 * schedule. DBOS refuses a registration after the launch, and each test that launches imports this module first.
 */
export const noopTestWorkflow = DBOS.registerWorkflow(async () => {}, { name: "test-noop-workflow" });

const DBOS_TEST_APP_NAME = "cortex-test";
const DBOS_TEST_APPLICATION_VERSION = "test-1";
const DBOS_TEST_EXECUTOR_ID = "test";

type SharedDbosState = {
    /** Settles when the last launch that a caller asked for ends. It never rejects, thus a failed launch does not stop the next one. */
    lastLaunch: Promise<void>;
    hasLaunched: boolean;
};

const shared: SharedDbosState = {
    lastLaunch: Promise.resolve(),
    hasLaunched: false,
};

function sanitizeWorkflowIdPrefix(prefix: string): string {
    let out = "";
    for (const char of prefix) {
        const safe =
            (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9") || char === "_" || char === "." || char === "-";
        out += safe ? char : "-";
    }
    return out;
}

export type DbosTestRig = {
    /** Per-test pool scoped to a fresh cortex schema via `search_path`. */
    pool: Pool;
    /** Per-test cortex schema name. */
    schemaName: string;
    /**
     * Mint a workflow ID unique to this test. Pass a prefix to make logs
     * and DB rows greppable (e.g. `chaos-`, `402-`). The returned ID is
     * always unique across the process — safe to use as DBOS `workflowID`.
     */
    nextWorkflowId(prefix?: string): string;
    /**
     * Tear the per-test schema down and release the per-test pool. Idempotent.
     * The shared DBOS engine and pgvector container are NOT shut down — the
     * process-exit hook handles those.
     */
    drop(): Promise<void>;
};

/** Parse a libpq-style connection string into individual DB_PG_* fields. */
function parseConnectionStringToEnv(url: string): {
    host: string;
    port: string;
    user: string;
    password: string;
    database: string;
} {
    const u = new URL(url);
    // pg accepts `127.0.0.1` and `localhost` interchangeably; preserve whatever
    // the caller wrote.
    return {
        host: u.hostname,
        port: u.port || "5432",
        user: decodeURIComponent(u.username),
        password: decodeURIComponent(u.password),
        database: decodeURIComponent(u.pathname.startsWith("/") ? u.pathname.slice(1) : u.pathname),
    };
}

/** Pull connection settings off a Pool's internal options. */
export function poolConnectionEnv(pool: Pool): {
    host: string;
    port: string;
    user: string;
    password: string;
    database: string;
} {
    const cfg = pool.options;
    if (cfg.connectionString) {
        return parseConnectionStringToEnv(cfg.connectionString);
    }
    return {
        host: cfg.host ?? "127.0.0.1",
        port: String(cfg.port ?? "5432"),
        user: cfg.user ?? "cortex",
        password: String(cfg.password ?? "cortex"),
        database: cfg.database ?? "cortex",
    };
}

const TEST_POLL_MS = 50;

/*
 * DBOS looks for the end of a workflow, a cancel, and the work of a queue each second, and a wait for a message sees a
 * cancel after 10 seconds. A test that waits for one of them would pay that time. The queues below get their interval
 * before the first launch, because the queue loop reads it at its start.
 */

// The queue of each resume and recovery. It has no row, and DBOS keeps a registration that it finds at the launch.
registerInternalQueue(INTERNAL_QUEUE_NAME, { minPollingIntervalMs: TEST_POLL_MS });

// The interval of a queue with a row is short only for the queue loop. The row keeps its own value.
// oxlint-disable-next-line typescript/unbound-method -- the wrapper below calls it with its own `this`
const listQueues = SystemDatabase.prototype.listQueues;
SystemDatabase.prototype.listQueues = async function (applicationName) {
    const queues = await listQueues.call(this, applicationName);
    return queues.map((queue) => ({ ...queue, pollingIntervalSec: Math.min(queue.pollingIntervalSec, TEST_POLL_MS / 1000) }));
};

// The loop looks for a new queue at this interval, a private static field. A release that renames it must fail here, and
// not make the tests slow.
const RECONCILE_FIELD = "reconcileIntervalMs";
if (typeof Reflect.get(wfQueueRunner.constructor, RECONCILE_FIELD) !== "number") throw new Error(`The queue loop of DBOS has no field ${RECONCILE_FIELD}.`);
Reflect.set(wfQueueRunner.constructor, RECONCILE_FIELD, TEST_POLL_MS);

/** The longest gap between two attempts of a step in a test. The count of the attempts stays as the code says it. */
const TEST_RETRY_SECONDS = 0.05;

let hasProductGaps = false;

// DBOS waits 1 second and more between two attempts of a step, and a test of a failure would pay each gap.
const runStep = DBOS.runStep.bind(DBOS);
DBOS.runStep = ((step, config = {}) =>
    runStep(
        step,
        hasProductGaps ? config : { ...config, intervalSeconds: Math.min(config.intervalSeconds ?? 1, TEST_RETRY_SECONDS), backoffRate: 1 },
    )) satisfies typeof DBOS.runStep;

/** Run work with the gaps between two attempts that the product gives, for a test of how long the attempts last. */
export async function withProductRetryGaps<T>(work: () => Promise<T>): Promise<T> {
    hasProductGaps = true;
    try {
        return await work();
    } finally {
        hasProductGaps = false;
    }
}

/** Launch the engine for the first time in this process, with the config of the test container. */
async function launchFirst(basePool: Pool): Promise<void> {
    const env = poolConnectionEnv(basePool);
    process.env.DB_PG_HOST = env.host;
    process.env.DB_PG_PORT = env.port;
    process.env.DB_PG_USER = env.user;
    process.env.DB_PG_PASSWORD = env.password;
    process.env.DB_PG_NAME = env.database;
    process.env.DB_PG_SSLMODE = "disable";
    process.env.DBOS_APP_NAME = DBOS_TEST_APP_NAME;
    process.env.DBOS_APPLICATION_VERSION = DBOS_TEST_APPLICATION_VERSION;
    // The harness picks executorID off HOSTNAME if set; pin it explicitly so
    // tests don't pick up the developer's hostname.
    process.env.HOSTNAME = DBOS_TEST_EXECUTOR_ID;
    await launchDbos({
        config: {
            dbHost: process.env.DB_PG_HOST,
            dbPort: process.env.DB_PG_PORT,
            dbName: process.env.DB_PG_NAME,
            dbUser: process.env.DB_PG_USER,
            dbPassword: process.env.DB_PG_PASSWORD,
            dbSslMode: "disable",
            appName: process.env.DBOS_APP_NAME,
            applicationVersion: process.env.DBOS_APPLICATION_VERSION,
            executorId: process.env.HOSTNAME,
        },
        logger: silentLogger,
    });
    shared.hasLaunched = true;

    const shutdown = (): void => {
        // Fire-and-forget — exit handlers can't await.
        void shutdownDbos({ logger: silentLogger });
    };
    process.once("beforeExit", shutdown);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
}

/** Launch the engine if it does not run. A launch after a test file shut it down reads the config that the first one set. */
async function launchIfDown(basePool: Pool): Promise<void> {
    if (!shared.hasLaunched) await launchFirst(basePool);
    if (!DBOS.isInitialized()) await DBOS.launch();
    const engine = DBOSExecutor.globalInstance;
    if (engine === undefined) throw new Error("DBOS is not launched.");
    engine.systemDatabase.dbPollingIntervalResultMs = TEST_POLL_MS;
    engine.systemDatabase.dbPollingIntervalEventMs = TEST_POLL_MS;
    engine.systemDatabase.dbPollingIntervalStreamMs = TEST_POLL_MS;
    engine.systemDatabase.dbPollingIntervalCancelMs = TEST_POLL_MS;
}

/**
 * Ensure DBOS is launched against the test container. Callers at the same
 * time wait for each other — DBOS.launch is not safe to call twice in
 * flight.
 */
function ensureDbosLaunched(basePool: Pool): Promise<void> {
    const launch = shared.lastLaunch.then(() => launchIfDown(basePool));
    shared.lastLaunch = launch.catch(() => undefined);
    return launch;
}

/**
 * Stand up the per-test slice of the rig: a fresh cortex schema, a
 * search-path-scoped pool returned for explicit injection, and a launched DBOS.
 */
export async function setupDbosForTests(testName: string): Promise<DbosTestRig> {
    const basePool = await getTestPool();
    await ensureDbosLaunched(basePool);

    const { pool, schemaName, drop } = await withSchemaBesideEngine(testName);

    let dropped = false;
    const safeDrop = async (): Promise<void> => {
        if (dropped) return;
        dropped = true;
        await drop();
    };

    return {
        pool,
        schemaName,
        nextWorkflowId(prefix?: string): string {
            const p = sanitizeWorkflowIdPrefix(prefix ?? "wf-");
            return `${p}${randomUUID()}`;
        },
        drop: safeDrop,
    };
}

/**
 * Convenience: pair with `bun:test`'s `beforeEach`/`afterEach` idioms.
 * Returns a fresh rig per call. The caller is responsible for invoking
 * `rig.drop()` from `afterEach` (or assigning the rig in `beforeEach`
 * via a closure variable).
 */
export async function withDbos(testName: string): Promise<DbosTestRig> {
    return setupDbosForTests(testName);
}

/**
 * Helper for the common pattern: wire `beforeEach` to assign a rig and
 * `afterEach` to drop it. Pass the consumer function a getter so it can
 * access the freshly-built rig after `beforeEach` ran.
 *
 *   let rig: DbosTestRig;
 *   beforeEach(async () => { rig = await withDbos("chaos"); });
 *   afterEach(async () => { await rig.drop(); });
 */
export function registerDbosLifecycle(testName: string, onReady: (rig: DbosTestRig) => void): void {
    let rig: DbosTestRig | undefined;
    beforeAll(async () => {
        rig = await setupDbosForTests(testName);
        onReady(rig);
    });
    afterEach(async () => {
        // No-op: per-test cleanup is the caller's job. This helper exists
        // for tests that want a single rig for an entire `describe` block.
    });
}

/**
 * Poll the durable workflow status until it lands in a terminal state.
 *
 * Why not `await handle.getResult()`? When a workflow throws, DBOS holds
 * two reject-chains on the same error: the internally-tracked
 * `workflowPromise` (registered in `systemDatabase.registerRunningWorkflow`)
 * and the handle's own promise. Awaiting one leaves the other floating,
 * and Bun's test runner surfaces the floater as a separate test failure.
 * The robust pattern is `handle.getResult().catch(() => {})` (silence the
 * handle's chain) followed by polling `getWorkflowStatus` to read the
 * durable terminal state.
 */
export async function waitForTerminal(workflowId: string, timeoutMs = 5_000): Promise<Awaited<ReturnType<typeof DBOS.getWorkflowStatus>>> {
    const deadline = Date.now() + timeoutMs;
    let status: Awaited<ReturnType<typeof DBOS.getWorkflowStatus>> = null;
    while (Date.now() < deadline) {
        status = await DBOS.getWorkflowStatus(workflowId);
        if (status && (status.status === "SUCCESS" || status.status === "ERROR" || status.status === "CANCELLED")) {
            return status;
        }
        await sleep(25);
    }
    return status;
}

/**
 * Wait for a self-cancelled workflow to stop. The durable status turns CANCELLED at the cancel call, but the
 * cancelled execution runs on until its next DBOS call. A resume in that gap lets the old execution finish the
 * workflow, thus the resumed body never runs. The handle settles only when the old execution stops.
 */
export async function waitForStopped(
    handle: { getResult(): Promise<unknown> },
    workflowId: string,
): Promise<Awaited<ReturnType<typeof DBOS.getWorkflowStatus>>> {
    const stopped = handle.getResult().catch(() => undefined);
    const status = await waitForTerminal(workflowId);
    await stopped;
    return status;
}
