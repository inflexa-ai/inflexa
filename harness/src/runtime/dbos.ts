/**
 * DBOS Transact bootstrap: the config of the engine, its launch, the
 * schedules of the scheduled workflows, and its shutdown.
 */

import { z } from "zod";

import { textOf } from "../lib/unknown-text.js";
import { DBOS, Error as DBOSErrors, type DBOSConfig, type DLogger } from "@dbos-inc/dbos-sdk";
import { Client } from "pg";
import type { Querier } from "../state/db.js";

import type { LogFields, Logger } from "../lib/logger.js";
import { presentGet } from "../lib/present.js";
import { DBOS_SYSTEM_POOL_SIZE } from "./pools.js";
import { errRecipe, okRecipe } from "./result-serialization.js";

/**
 * Narrow config slice the DBOS bootstrap reads. Composition roots map their
 * validated `Env` onto this and pass the executor id in (the harness reads no env).
 */
export type DbosConfig = {
    readonly dbHost: string;
    readonly dbPort: string;
    readonly dbName: string;
    readonly dbUser: string;
    readonly dbPassword: string;
    readonly dbSslMode: "disable" | "require" | "verify-ca" | "verify-full";
    readonly appName: string;
    readonly applicationVersion?: string;
    /** Stable per-pod executor id (e.g. `process.env.HOSTNAME ?? "local-dev"`). */
    readonly executorId: string;
    /**
     * Least severe SDK record forwarded to the host's `Logger` (winston level
     * names; the SDK's own default is `info`). The SDK's lines ride the
     * harness `Logger` seam under `[dbos.sdk]`, so this threshold is applied by
     * the bridge, not by the SDK. Interactive embedders pass `warn` so the
     * launch banner and migration chatter stay out of their logs; the server
     * root omits it and keeps the informative default.
     */
    readonly logLevel?: string;
    /**
     * Emit DBOS workflow and step spans on the globally registered
     * TracerProvider, and run every workflow and step body under an active
     * OTel context. Default `false`.
     *
     * DBOS installs nothing of its own here: with no OTLP endpoint of its own it
     * probes the global provider and, when one is registered, emits under the
     * instrumentation scope `dbos-tracer` through that provider's processors.
     * A host that registers no provider (the CLI passes a no-op
     * `initTelemetry`) must leave this off, otherwise the SDK installs its own
     * `BasicTracerProvider` and every span is created and never exported.
     *
     * Attribute names follow the `dbos.*` semantic-convention layout
     * (`otelAttributeFormat: "semconv"`).
     *
     * The harness TracerProvider shapes what the SDK emits (`lib/otel-spans.ts`):
     * a workflow declared with `untracedWorkflow` is not recorded, a replayed
     * `cached=true` span is dropped before export, a step body that calls
     * `stableSpan` is exported under a stable name with its id in an
     * `inflexa.*` attribute, and the step of an agent-loop model call or tool
     * call writes no span. The step name DBOS records is unchanged.
     *
     * Known SDK behavior a host must plan for: a recovered workflow starts a
     * new root trace, with no link to the trace of the original execution.
     */
    readonly tracingEnabled?: boolean;
};

/** DBOS lifecycle facts a host's readiness probe reports on. */
export type DbosState = {
    launched: boolean;
    recoveryStarted: boolean;
};

const state: DbosState = {
    launched: false,
    recoveryStarted: false,
};

/**
 * Build the Postgres URL DBOS uses for its system database. Reuses the
 * existing `DB_PG_*` env vars; sslmode is propagated as a query string so
 * DBOS's underlying `pg.Pool` honours it.
 *
 * The sslmode must mirror the app pool's mapping in `lib/storage.ts`:
 * `require` means "encrypt, don't verify the chain" there, but
 * `pg-connection-string` parses bare `require` as an alias for `verify-full`
 * (full chain verification). Against RDS — whose CA isn't in Node's default
 * trust store — that fails with SELF_SIGNED_CERT_IN_CHAIN. Emit `no-verify`
 * so DBOS's pool gets `rejectUnauthorized: false`, matching the app pool.
 */
function dbosSslMode(mode: DbosConfig["dbSslMode"]): string {
    if (mode === "disable") return "disable";
    if (mode === "verify-ca" || mode === "verify-full") return "verify-full";
    return "no-verify";
}

function systemDatabaseUrl(config: DbosConfig): string {
    const user = encodeURIComponent(config.dbUser);
    const password = encodeURIComponent(config.dbPassword);
    const host = config.dbHost;
    const port = config.dbPort;
    const database = encodeURIComponent(config.dbName);
    return `postgresql://${user}:${password}@${host}:${port}/${database}?sslmode=${dbosSslMode(config.dbSslMode)}`;
}

/** The start of the server and the oid of the database: two servers can each hold a database of the same name. */
const DATABASE_IDENTITY = `SELECT current_database() AS name, extract(epoch FROM pg_postmaster_start_time()) || '/' || oid AS identity
    FROM pg_database WHERE datname = current_database()`;

/** A server that takes the connection and never answers must not block the boot. */
const PROBE_TIMEOUT_MS = 10_000;

type DatabaseIdentity = { readonly name: string; readonly identity: string };

/**
 * Refuse a pool that is not on the system database of DBOS. A launch commits the row of a run and its workflow in one
 * transaction of the pool, and the purge and the cancel read `dbos.workflow_status` through it.
 */
export async function assertPoolOnDbosDatabase({ pool, config }: { pool: Querier; config: DbosConfig }): Promise<void> {
    const rule = "The pool of the harness must connect to the system database of DBOS.";
    const app = (await pool.query<DatabaseIdentity>(DATABASE_IDENTITY)).rows[0];
    const client = new Client({ connectionString: systemDatabaseUrl(config), connectionTimeoutMillis: PROBE_TIMEOUT_MS, query_timeout: PROBE_TIMEOUT_MS });
    // An `error` event with no listener ends the process. A lost connection fails the statement too, thus the catch below reports it.
    client.on("error", () => undefined);
    let dbos: DatabaseIdentity | undefined;
    try {
        await client.connect();
        dbos = (await client.query<DatabaseIdentity>(DATABASE_IDENTITY)).rows[0];
    } catch (cause) {
        throw new Error(`${rule} The system database "${config.dbName}" on ${config.dbHost}:${config.dbPort} does not answer.`, { cause });
    } finally {
        await client.end().catch(() => undefined);
    }
    if (app?.identity === dbos?.identity) return;
    throw new Error(
        `${rule} The pool is on the database "${app?.name ?? "unknown"}", and DBOS uses "${config.dbName}" on ${config.dbHost}:${config.dbPort}. ` +
            "Give the two the same host, port, and database.",
    );
}

/** Winston severity ranks, ascending verbosity — the scale `DbosConfig.logLevel` names. */
const SDK_LOG_LEVEL_RANK: Readonly<Record<string, number>> = {
    error: 0,
    warn: 1,
    info: 2,
    http: 3,
    verbose: 4,
    debug: 5,
    silly: 6,
};

const SDK_DEFAULT_LOG_LEVEL = "info";

/**
 * Bridge the SDK's internal logger onto the harness `Logger` seam, so the
 * SDK's own lines (`Recovering N workflows…`, migration chatter) land in the
 * host's sink instead of on the process console. The SDK does not filter by
 * `logLevel` before it delegates to a custom logger, so the threshold is
 * applied here. Records arrive as strings; an `Error` arrives as its message
 * with the stack (and cause chain) in `metadata.stack`; inside a workflow or
 * step body `metadata.span.attributes` carries the operation context, which
 * rides as fields.
 */
export function dbosSdkLogger(logger: Logger, logLevel: string | undefined): DLogger {
    const sink = logger.named("sdk");
    const threshold =
        SDK_LOG_LEVEL_RANK[logLevel ?? SDK_DEFAULT_LOG_LEVEL] ?? presentGet(SDK_LOG_LEVEL_RANK, SDK_DEFAULT_LOG_LEVEL, "the default log-level rank");
    const passes = (level: keyof typeof SDK_LOG_LEVEL_RANK): boolean => presentGet(SDK_LOG_LEVEL_RANK, level, "the log-level rank") <= threshold;
    const fields = (metadata: Parameters<DLogger["error"]>[1]): LogFields | undefined => {
        const attributes = metadata?.span?.attributes;
        const stack = metadata?.stack;
        if (attributes === undefined && stack === undefined) return undefined;
        return { ...attributes, stack };
    };
    const message = (entry: unknown): string => (typeof entry === "string" ? entry : textOf(entry));
    return {
        debug: (entry, metadata) => {
            if (passes("debug")) sink.debug(message(entry), fields(metadata));
        },
        info: (entry, metadata) => {
            if (passes("info")) sink.info(message(entry), fields(metadata));
        },
        warn: (entry, metadata) => {
            if (passes("warn")) sink.warn(message(entry), fields(metadata));
        },
        error: (entry, metadata) => {
            if (passes("error")) sink.error(message(entry), fields(metadata));
        },
    };
}

/**
 * The version of a host that gives none. It stays the same across upgrades, thus a paused workflow recovers after an
 * upgrade. A change of the operations of a workflow body goes behind `DBOS.patch`. A new value strands each workflow
 * that runs under the old one.
 */
const SHARED_APPLICATION_VERSION = "PATCHING_ENABLED";

/**
 * The SDK config `launchDbos` sets. Pure over `DbosConfig`, so a test can
 * assert on the mapping without a launch.
 */
export function dbosSdkConfig(config: DbosConfig, logger: Logger): DBOSConfig {
    return {
        name: config.appName,
        systemDatabaseUrl: systemDatabaseUrl(config),
        systemDatabasePoolSize: DBOS_SYSTEM_POOL_SIZE,
        executorID: config.executorId,
        // DBOS ignores an empty version and computes one from the code, which changes at each upgrade.
        applicationVersion: config.applicationVersion || SHARED_APPLICATION_VERSION,
        logLevel: config.logLevel,
        logger: dbosSdkLogger(logger, config.logLevel),
        tracingEnabled: config.tracingEnabled ?? false,
        otelAttributeFormat: "semconv",
    };
}

/**
 * Whether a failure ends the execution because it no longer owns its workflow. A
 * cancel raises `DBOSWorkflowCancelledError` at the next operation. A cancel that
 * lands while a step runs clears the owner of the workflow, and the record of the
 * step then raises `DBOSWorkflowConflictError`. Neither execution may write a
 * terminal state, thus each one leaves with the error.
 */
export function isWorkflowCancellation(err: unknown): boolean {
    return err instanceof DBOSErrors.DBOSWorkflowCancelledError || err instanceof DBOSErrors.DBOSWorkflowConflictError;
}

/** One scheduled workflow: a registered workflow, and the crontab that starts it. */
export type WorkflowSchedule = {
    readonly scheduleName: string;
    readonly workflowFn: () => Promise<void>;
    /** A crontab with an optional leading field for the seconds. */
    readonly schedule: string;
};

const pendingSchedules = new Map<string, WorkflowSchedule>();

/**
 * Schedule a registered workflow. DBOS stores a schedule in its system database,
 * and it accepts one only after the launch, thus `launchDbos` applies each
 * schedule of this list. A second call with the same name replaces the first.
 */
export function scheduleWorkflow(schedule: WorkflowSchedule): void {
    pendingSchedules.set(schedule.scheduleName, schedule);
}

/**
 * Store each schedule of {@link scheduleWorkflow} in the system database, and delete each stored schedule of this
 * application that no code registers. DBOS only upserts, thus a schedule of a removed workflow fires on each tick and
 * finds no function. Each schedule of the harness goes through `scheduleWorkflow`.
 */
export async function applyWorkflowSchedules(): Promise<void> {
    if (pendingSchedules.size > 0) await DBOS.applySchedules([...pendingSchedules.values()]);
    for (const stored of await DBOS.listSchedules()) {
        if (!pendingSchedules.has(stored.scheduleName)) await DBOS.deleteSchedule(stored.scheduleName);
    }
}

let resultRecipesRegistered = false;

/**
 * DBOS refuses a registration after the launch, and the registry of SuperJSON
 * is global to the process, thus a relaunch keeps the recipes.
 */
function registerResultSerialization(): void {
    if (resultRecipesRegistered) return;
    DBOS.registerSerialization(okRecipe);
    DBOS.registerSerialization(errRecipe);
    resultRecipesRegistered = true;
}

/**
 * Launch DBOS. Idempotent — a second call is a no-op so tests that drive
 * the harness twice (or accidentally double-import) don't re-launch.
 *
 * Order is load-bearing: `setConfig` and the `Result` recipes must precede
 * `launch`, and `launch` must resolve before the HTTP listener accepts traffic
 * (otherwise the readiness probe could 200 against a runtime that can't own
 * workflows).
 */
export async function launchDbos({ config, logger: injected }: { config: DbosConfig; logger: Logger }): Promise<void> {
    if (state.launched) return;

    const logger = injected.named("dbos");
    const sdkConfig = dbosSdkConfig(config, logger);

    DBOS.setConfig(sdkConfig);
    registerResultSerialization();

    const start = performance.now();
    await DBOS.launch();
    await applyWorkflowSchedules();
    state.launched = true;
    state.recoveryStarted = true;
    logger.info("launched", {
        executorID: sdkConfig.executorID,
        applicationVersion: sdkConfig.applicationVersion,
        tracingEnabled: sdkConfig.tracingEnabled,
        durationMs: Math.round(performance.now() - start),
    });
}

/**
 * Shut DBOS down. In-flight workflows are marked recoverable so another
 * replica (or this pod on restart) can adopt them. Never throws — the
 * outer shutdown sequence must close the pg.Pool and flush exporters even
 * if DBOS shutdown fails.
 *
 * Must run after HTTP has drained (so no inbound request is orphaned) and
 * before the application pool closes (DBOS needs the system DB).
 */
export async function shutdownDbos({ logger: injected }: { logger: Logger }): Promise<void> {
    if (!state.launched) return;
    const logger = injected.named("dbos");
    const start = performance.now();
    try {
        await DBOS.shutdown();
        logger.info("shutdown", { durationMs: Math.round(performance.now() - start) });
    } catch (err) {
        logger.error("shutdown failed", {
            ...logger.errorFields(err),
            durationMs: Math.round(performance.now() - start),
        });
    } finally {
        state.launched = false;
        state.recoveryStarted = false;
    }
}

/**
 * Cancel any legacy `ephemeral:`-prefixed PENDING workflow this executor owns
 * before `launchDbos`, whose recovery would otherwise re-dispatch rows created
 * by older releases. No current workflow creates this prefix. DBOS has no
 * "zero recovery" knob, and
 * `launch()` starts recovery itself, so there is no post-launch window to
 * cancel from — the only race-free point is a direct system-DB UPDATE before
 * launch. A CANCELLED row is excluded from the recovery query (which selects
 * `status='PENDING'`). The `dbos.workflow_status` coupling is the price of
 * pre-launch timing, and this is the sole module that owns DBOS. The system
 * DB is the same database as the app pool, so the pool reaches it directly.
 */
export async function sweepEphemeralWorkflows({
    pool,
    logger: injectedLogger,
    executorId,
}: {
    pool: Querier;
    logger: Logger;
    /** Stable per-pod executor id — must match `launchDbos`'s `executorId`. */
    executorId: string;
}): Promise<void> {
    const logger = injectedLogger.named("dbos");
    const executorID = executorId;
    try {
        const { rowCount } = await pool.query({
            text: `UPDATE dbos.workflow_status
                SET status = 'CANCELLED', updated_at = $1
              WHERE status = 'PENDING'
                AND executor_id = $2
                AND workflow_uuid LIKE 'ephemeral:%'`,
            values: [Date.now(), executorID],
        });
        if (rowCount && rowCount > 0) {
            logger.info("swept legacy ephemeral workflow rows", { executorID, swept: rowCount });
        }
    } catch (err) {
        // First-ever boot: DBOS has not created its schema yet — nothing to sweep.
        if (z.object({ code: z.literal("42P01") }).safeParse(err).success) {
            return;
        }
        logger.error("legacy ephemeral-row sweep failed", { executorID, ...logger.errorFields(err) });
    }
}

/** Snapshot of DBOS lifecycle state — read by the readiness probe. */
export function dbosState(): DbosState {
    return { ...state };
}

/** Test hook: force-reset state without calling DBOS. Test-only. */
export function __resetDbosStateForTest(): void {
    state.launched = false;
    state.recoveryStarted = false;
}

/** Test hook: mark launched without calling DBOS. Test-only. */
export function __setDbosStateForTest(next: Partial<DbosState>): void {
    if (next.launched !== undefined) state.launched = next.launched;
    if (next.recoveryStarted !== undefined) state.recoveryStarted = next.recoveryStarted;
}
