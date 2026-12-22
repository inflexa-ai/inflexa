import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool } from "@inflexa-ai/harness";
import { err, ok, Result } from "neverthrow";
import { z } from "zod";

import { describeCause } from "../../src/lib/cause.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, consistsOf } from "../../src/lib/text.ts";
import { runAfter } from "../../src/lib/timer.ts";
import { DEFAULT_IMAGE } from "../../src/modules/infra/postgres_types.ts";

/** Digest-pinned Postgres + pgvector image reused from `cli/src/modules/infra/postgres_types.ts`. */
export const EPHEMERAL_PG_IMAGE = DEFAULT_IMAGE;

/** Prefix required on every Postgres database created by this suite. */
export const TRIAL_DB_PREFIX = "crash_rec_";

const SUITE_DB_ALPHABET = `${ASCII_LOWERCASE}${ASCII_DIGITS}_`;
const TLS_QUERY_PARAMS = ["sslrootcert", "sslcert", "sslkey", "sslcrl"] as const;
const INSPECTION_STATEMENT_TIMEOUT_MS = 5_000;
const DOCKER_RUN_TIMEOUT_MS = 30_000;
const DOCKER_PROBE_TIMEOUT_MS = 5_000;
const DOCKER_RM_TIMEOUT_MS = 15_000;

/** Validated Postgres connection coordinates used by parent and child workers. */
export type PgConnectionConfig = {
    /** Postgres host name or IPv4/IPv6 address (brackets stripped for IPv6). */
    readonly host: string;
    /** Postgres TCP port. */
    readonly port: number;
    /** Database name for admin connections (`postgres` or URL path). */
    readonly database: string;
    /** Postgres role name. */
    readonly user: string;
    /** Postgres password. */
    readonly password: string;
    /** SSL mode (`disable` only because `bootHarnessRuntime` hardcodes `sslMode: "disable"`). */
    readonly sslMode: "disable";
};

/** Error returned when an external Postgres URL cannot be parsed or uses an unsupported option. */
export type PgUrlError = { readonly type: "invalid_pg_url"; readonly message: string };

/** Error returned when starting or probing the ephemeral Docker Postgres container fails. */
export type PgBootError = { readonly type: "pg_boot_failed"; readonly message: string };

/** Parse a `postgres://` or `postgresql://` connection string into {@link PgConnectionConfig}. */
export function parsePgUrl(rawUrl: string): Result<PgConnectionConfig, PgUrlError> {
    const parsed = Result.fromThrowable(
        () => {
            const url = new URL(rawUrl);
            const rawDb = url.pathname.startsWith("/") ? url.pathname.slice(1) : url.pathname;
            const database = decodeURIComponent(rawDb) || "postgres";
            const user = decodeURIComponent(url.username || "postgres");
            const password = decodeURIComponent(url.password || "");
            return { url, database, user, password };
        },
        (cause): PgUrlError => ({ type: "invalid_pg_url", message: describeCause(cause) }),
    )();
    if (parsed.isErr()) return err(parsed.error);

    const { url, database, user, password } = parsed.value;
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
        return err({ type: "invalid_pg_url", message: `unsupported protocol \`${url.protocol}\`; expected postgres: or postgresql:` });
    }
    if (!url.hostname) {
        return err({ type: "invalid_pg_url", message: "Postgres URL is missing a hostname" });
    }
    const host = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
    const port = url.port === "" ? 5432 : Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return err({ type: "invalid_pg_url", message: `invalid Postgres port \`${url.port}\`` });
    }
    for (const rawSslMode of url.searchParams.getAll("sslmode")) {
        if (rawSslMode !== "disable") {
            return err({
                type: "invalid_pg_url",
                message: `unsupported sslmode \`${rawSslMode}\`; bootHarnessRuntime requires sslmode=disable`,
            });
        }
    }
    for (const rawSsl of url.searchParams.getAll("ssl")) {
        if (rawSsl !== "0" && rawSsl !== "false") {
            return err({
                type: "invalid_pg_url",
                message: `unsupported ssl parameter \`${rawSsl}\`; bootHarnessRuntime requires sslmode=disable`,
            });
        }
    }
    for (const tlsParam of TLS_QUERY_PARAMS) {
        if (url.searchParams.has(tlsParam)) {
            return err({
                type: "invalid_pg_url",
                message: `unsupported TLS parameter \`${tlsParam}\`; bootHarnessRuntime requires sslmode=disable`,
            });
        }
    }

    return ok({ host, port, database, user, password, sslMode: "disable" });
}

function sanitizeIdentifierPart(raw: string): string {
    let out = "";
    for (const ch of raw.toLowerCase()) {
        out += SUITE_DB_ALPHABET.includes(ch) && ch !== "_" ? ch : "_";
    }
    return out.length > 0 ? out : "trial";
}

/**
 * Build a safe, isolated Postgres database name prefixed with {@link TRIAL_DB_PREFIX} (<= 63 chars).
 * Truncates only the `trialId` slug so `seq`, `pid`, and `nonce` are never lost.
 */
export function buildTrialDbName(trialId: string, pid: number, nonce: string, seq = 0): string {
    const safeNonce = sanitizeIdentifierPart(nonce).slice(0, 10);
    const suffix = `_${seq}_${pid}_${safeNonce}`;
    const maxTrialLen = Math.max(1, 63 - TRIAL_DB_PREFIX.length - suffix.length);
    const safeTrial = sanitizeIdentifierPart(trialId).slice(0, maxTrialLen);
    return `${TRIAL_DB_PREFIX}${safeTrial}${suffix}`.slice(0, 63);
}

/** Guard ensuring `DROP DATABASE` only ever touches databases minted by this suite. */
export function isSuiteManagedDbName(dbName: string): boolean {
    if (!dbName.startsWith(TRIAL_DB_PREFIX) || dbName.length <= TRIAL_DB_PREFIX.length || dbName.length > 63) {
        return false;
    }
    return consistsOf(dbName, SUITE_DB_ALPHABET);
}

/** Terminate a live child through its `Bun.Subprocess` handle with `SIGKILL` (never a stale raw PID). */
export function killChild(child: Bun.Subprocess): boolean {
    if (child.exitCode !== null) return false;
    return Result.fromThrowable(
        () => {
            child.kill("SIGKILL");
            return true;
        },
        () => false,
    )().unwrapOr(false);
}

/** Result of one bounded `docker` CLI subprocess invocation. */
export type DockerCommandResult = {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
};

/** Run a synchronous `docker` CLI command with a hard timeout and `Result` error handling (never throws `ENOENT`). */
export function runDockerSync(
    args: readonly string[],
    timeoutMs: number,
    executable = "docker",
): Result<DockerCommandResult, string> {
    return Result.fromThrowable(
        () => {
            const res = Bun.spawnSync([executable, ...args], {
                stdin: "ignore",
                timeout: timeoutMs,
                killSignal: "SIGKILL",
            });
            return {
                exitCode: res.exitCode,
                stdout: res.stdout.toString().trim(),
                stderr: res.stderr.toString().trim(),
            };
        },
        (cause) => describeCause(cause),
    )();
}

/** Minimal `pg.Pool`-compatible client contract used by {@link queryBounded} and {@link execBounded}. */
export type BoundedPoolClient = {
    query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
    release(): void;
};

/** Minimal `pg.Pool`-compatible pool contract used by {@link queryBounded} and {@link execBounded}. */
export type BoundedPoolLike = {
    connect(): Promise<BoundedPoolClient>;
};

const configuredClients = new WeakSet<object>();

async function runOnBoundedClient(
    pool: BoundedPoolLike,
    sql: string,
    params: readonly unknown[] | undefined,
    timeoutMs: number,
): Promise<{ rows: unknown[] }> {
    const client = await pool.connect();
    try {
        if (!configuredClients.has(client)) {
            await client.query(`SET statement_timeout = ${Math.max(1, Math.trunc(timeoutMs))}`);
            configuredClients.add(client);
        }
        return await client.query(sql, params !== undefined ? [...params] : undefined);
    } finally {
        client.release();
    }
}

/** Execute a DDL or void statement through a pool with per-client `statement_timeout`. */
export async function execBounded(
    pool: BoundedPoolLike,
    sql: string,
    timeoutMs: number = INSPECTION_STATEMENT_TIMEOUT_MS,
): Promise<void> {
    await runOnBoundedClient(pool, sql, undefined, timeoutMs);
}

/**
 * Execute a query through a pool with per-client `statement_timeout` (covering fresh reconnects
 * after idle timeout) and validate every returned row against `rowSchema`.
 */
export async function queryBounded<T>(
    pool: BoundedPoolLike,
    sql: string,
    rowSchema: z.ZodType<T>,
    params?: readonly unknown[],
    timeoutMs: number = INSPECTION_STATEMENT_TIMEOUT_MS,
): Promise<{ rows: T[] }> {
    const raw = await runOnBoundedClient(pool, sql, params, timeoutMs);
    return { rows: raw.rows.map((row) => rowSchema.parse(row)) };
}

/** Process and resource cleanup registry shared across the suite invocation. */
export type CleanupRegistry = {
    /** True once `teardown()` has begun; callers must not allocate new resources afterwards. */
    isTornDown(): boolean;
    /** Track a live child process, or kill it immediately if `teardown()` already began. */
    trackChild(child: Bun.Subprocess): void;
    /** Stop tracking a child after it exits. */
    untrackChild(child: Bun.Subprocess): void;
    /** Create and track an isolated temporary home directory for one trial (throws after teardown). */
    createTempHome(label: string): string;
    /** Remove and untrack one trial temporary home directory, recording any failure. */
    removeTempHome(dir: string): void;
    /** Record a suite-created Postgres database name for cleanup (before `CREATE DATABASE`). */
    trackDatabase(dbName: string): void;
    /** Remove a database name after it has been dropped cleanly. */
    untrackDatabase(dbName: string): void;
    /** Record an ephemeral Docker container name for removal on exit (before `docker run`). */
    setDockerContainer(containerName: string): void;
    /** Record one cleanup failure so the suite prints it and exits non-zero. */
    recordCleanupFailure(message: string): void;
    /** Snapshot all recorded cleanup failures. */
    getCleanupFailures(): readonly string[];
    /** Send `SIGKILL` via handle to every tracked live child process. */
    killAllChildren(): void;
    /** Kill all children, remove all temp homes, and tear down managed DBs or container; concurrent callers await completion. */
    teardown(dropDb?: (dbName: string) => Promise<void>): Promise<void>;
};

/** Create a cleanup registry that guarantees zero orphan processes, temp dirs, DBs, or containers. */
export function createCleanupRegistry(): CleanupRegistry {
    const children = new Set<Bun.Subprocess>();
    const tempDirs = new Set<string>();
    const databases = new Set<string>();
    const cleanupFailures: string[] = [];
    let dockerContainer: string | null = null;
    let teardownPromise: Promise<void> | null = null;

    const recordCleanupFailure = (message: string): void => {
        cleanupFailures.push(message);
        console.error(`[crash-recovery] cleanup failed: ${message}`);
    };

    const killAllChildren = (): void => {
        for (const child of children) {
            killChild(child);
        }
        children.clear();
    };

    const removeTempHome = (dir: string): void => {
        tempDirs.delete(dir);
        const removed = Result.fromThrowable(
            () => rmSync(dir, { recursive: true, force: true }),
            (cause) => describeCause(cause),
        )();
        if (removed.isErr()) {
            recordCleanupFailure(`remove temp home ${dir}: ${removed.error}`);
        }
    };

    return {
        isTornDown() {
            return teardownPromise !== null;
        },
        trackChild(child) {
            if (teardownPromise !== null) {
                killChild(child);
                return;
            }
            children.add(child);
        },
        untrackChild(child) {
            children.delete(child);
        },
        createTempHome(label) {
            if (teardownPromise !== null) {
                throw new Error("suite teardown in progress; refusing to allocate temp home");
            }
            const safe = sanitizeIdentifierPart(label).slice(0, 24);
            const dir = realpathSync(mkdtempSync(join(tmpdir(), `inflexa-crash-${safe}-`)));
            tempDirs.add(dir);
            return dir;
        },
        removeTempHome,
        trackDatabase(dbName) {
            if (isSuiteManagedDbName(dbName)) databases.add(dbName);
        },
        untrackDatabase(dbName) {
            databases.delete(dbName);
        },
        setDockerContainer(containerName) {
            dockerContainer = containerName;
        },
        recordCleanupFailure,
        getCleanupFailures() {
            return [...cleanupFailures];
        },
        killAllChildren,
        teardown(dropDb) {
            if (teardownPromise !== null) return teardownPromise;
            teardownPromise = (async () => {
                killAllChildren();
                for (const dir of [...tempDirs]) removeTempHome(dir);
                if (dockerContainer !== null) {
                    const name = dockerContainer;
                    dockerContainer = null;
                    const removed = runDockerSync(["rm", "-f", "-v", name], DOCKER_RM_TIMEOUT_MS);
                    if (removed.isErr()) {
                        recordCleanupFailure(`docker rm -f -v ${name}: ${removed.error}`);
                    } else if (removed.value.exitCode !== 0 && !removed.value.stderr.includes("No such container")) {
                        recordCleanupFailure(`docker rm -f -v ${name} (exit=${removed.value.exitCode}): ${removed.value.stderr}`);
                    }
                    databases.clear();
                    return;
                }
                if (dropDb !== undefined) {
                    for (const dbName of [...databases]) {
                        if (!isSuiteManagedDbName(dbName)) continue;
                        try {
                            await dropDb(dbName);
                        } catch (cause) {
                            recordCleanupFailure(`drop database ${dbName}: ${describeCause(cause)}`);
                        }
                    }
                }
                databases.clear();
            })();
            return teardownPromise;
        },
    };
}

/** Result of awaiting a bounded child process. */
export type ChildWaitResult = {
    /** Numeric exit code returned by Bun. */
    readonly exitCode: number;
    /** OS signal that killed the child, or `null`. */
    readonly signalCode: string | null;
    /** True when the watchdog killed the child after `timeoutMs`. */
    readonly timedOut: boolean;
};

/** Handle for a watchdog installed immediately when a child process spawns. */
export type ChildWatchdog = {
    /** Wait for child exit and cancel the watchdog timer. */
    awaitExit(): Promise<ChildWaitResult>;
};

/** Install a hard `SIGKILL` watchdog timer immediately at child spawn time. */
export function startChildWatchdog(
    child: Bun.Subprocess,
    timeoutMs: number,
    registry: CleanupRegistry,
): ChildWatchdog {
    let timedOut = false;
    const stopTimer = runAfter(
        timeoutMs,
        () => {
            if (child.exitCode === null) {
                timedOut = true;
                killChild(child);
            }
        },
        { unref: true },
    );
    return {
        async awaitExit() {
            try {
                const exitCode = await child.exited;
                return { exitCode, signalCode: child.signalCode, timedOut };
            } finally {
                stopTimer();
                registry.untrackChild(child);
            }
        },
    };
}

/** Handle to the Postgres instance backing the suite run. */
export type SuitePostgres = {
    /** Connection settings for the admin database. */
    readonly adminConfig: PgConnectionConfig;
    /** Create an isolated trial database with `vector` extension and bounded single-connection pool. */
    createTrialDatabase(trialId: string): Promise<{ dbName: string; pool: ReturnType<typeof createPool> }>;
    /** Drop one suite-managed trial database using `WITH (FORCE)` and report any failure. */
    dropTrialDatabase(dbName: string): Promise<void>;
    /** Await any in-flight DB creations, tear down container/DBs, and close the admin pool. */
    close(): Promise<void>;
};

async function startEphemeralDockerPostgres(registry: CleanupRegistry): Promise<Result<PgConnectionConfig, PgBootError>> {
    const containerName = `inflexa-crash-pg-${process.pid}-${Date.now()}`;
    // Register the container name before `docker run` so a signal mid-startup still removes it.
    registry.setDockerContainer(containerName);
    const started = runDockerSync(
        [
            "run",
            "-d",
            "--rm",
            "--name",
            containerName,
            "-e",
            "POSTGRES_USER=cortex",
            "-e",
            "POSTGRES_PASSWORD=cortex",
            "-e",
            "POSTGRES_DB=postgres",
            "-p",
            "127.0.0.1::5432",
            EPHEMERAL_PG_IMAGE,
            "postgres",
            "-c",
            "fsync=off",
            "-c",
            "synchronous_commit=off",
        ],
        DOCKER_RUN_TIMEOUT_MS,
    );
    if (started.isErr()) {
        return err({ type: "pg_boot_failed", message: `failed to spawn docker for ${EPHEMERAL_PG_IMAGE}: ${started.error}` });
    }
    if (started.value.exitCode !== 0) {
        return err({ type: "pg_boot_failed", message: `failed to start ${EPHEMERAL_PG_IMAGE}: ${started.value.stderr}` });
    }

    let ready = false;
    for (let i = 0; i < 80; i++) {
        if (registry.isTornDown()) {
            return err({ type: "pg_boot_failed", message: "suite teardown requested while waiting for Postgres" });
        }
        const probe = runDockerSync(["exec", containerName, "pg_isready", "-U", "cortex"], DOCKER_PROBE_TIMEOUT_MS);
        if (probe.isOk() && probe.value.exitCode === 0) {
            ready = true;
            break;
        }
        await Bun.sleep(250);
    }
    if (!ready) {
        return err({ type: "pg_boot_failed", message: `ephemeral Postgres container \`${containerName}\` did not become ready in time` });
    }

    const portProbe = runDockerSync(["port", containerName, "5432/tcp"], DOCKER_PROBE_TIMEOUT_MS);
    if (portProbe.isErr() || portProbe.value.exitCode !== 0) {
        const msg = portProbe.isErr() ? portProbe.error : portProbe.value.stderr;
        return err({ type: "pg_boot_failed", message: `failed to inspect mapped host port for \`${containerName}\`: ${msg}` });
    }
    const firstLine = portProbe.value.stdout.split("\n")[0] ?? "";
    const port = Number(firstLine.split(":").pop());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return err({ type: "pg_boot_failed", message: `invalid mapped host port for \`${containerName}\`: ${firstLine}` });
    }

    return ok({ host: "127.0.0.1", port, database: "postgres", user: "cortex", password: "cortex", sslMode: "disable" });
}

const BackendCountSchema = z.object({ count: z.number().int() });

/** Connect to an external Postgres URL or boot an ephemeral `pgvector` Docker container. */
export async function openSuitePostgres(
    externalPgUrl: string | undefined,
    registry: CleanupRegistry,
): Promise<Result<SuitePostgres, PgUrlError | PgBootError>> {
    const pgUrl = externalPgUrl?.trim() ?? "";
    const ephemeral = pgUrl === "";
    const configResult: Result<PgConnectionConfig, PgUrlError | PgBootError> = ephemeral
        ? await startEphemeralDockerPostgres(registry)
        : parsePgUrl(pgUrl);
    if (configResult.isErr()) return err(configResult.error);

    const adminConfig = configResult.value;
    const adminPool = createPool({
        host: adminConfig.host,
        port: String(adminConfig.port),
        database: adminConfig.database,
        user: adminConfig.user,
        password: adminConfig.password,
        sslMode: adminConfig.sslMode,
        poolMax: "1",
    });

    let connected = false;
    for (let i = 0; i < 60; i++) {
        if (registry.isTornDown()) break;
        try {
            await execBounded(adminPool, "SELECT 1");
            await Bun.sleep(150);
            await execBounded(adminPool, "SELECT 1");
            connected = true;
            break;
        } catch {
            await Bun.sleep(250);
        }
    }
    if (!connected) {
        await adminPool.end().catch(() => undefined);
        return err({ type: "pg_boot_failed", message: `could not connect to Postgres at ${adminConfig.host}:${adminConfig.port}` });
    }

    const nonce = Date.now().toString(36);
    let seq = 0;
    const inFlightCreations = new Set<Promise<unknown>>();
    let closePromise: Promise<void> | null = null;

    const dropTrialDatabase = async (dbName: string): Promise<void> => {
        if (!isSuiteManagedDbName(dbName)) return;
        try {
            // The server closes the backend of an ended client a little after the end. A forced drop before that kills
            // the backend under a client of this process that still reads it, and the client throws with no handler.
            for (let wait = 0; wait < 200; wait++) {
                const { rows } = await queryBounded(adminPool, "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1", BackendCountSchema, [
                    dbName,
                ]);
                if ((rows[0]?.count ?? 0) === 0) break;
                await Bun.sleep(25);
            }
            await execBounded(adminPool, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`, 15_000);
            registry.untrackDatabase(dbName);
        } catch (cause) {
            registry.recordCleanupFailure(`DROP DATABASE "${dbName}": ${describeCause(cause)}`);
        }
    };

    const createTrialDatabase = async (trialId: string): Promise<{ dbName: string; pool: ReturnType<typeof createPool> }> => {
        if (registry.isTornDown() || closePromise !== null) {
            throw new Error("suite teardown in progress; refusing to create trial database");
        }
        seq += 1;
        const dbName = buildTrialDbName(trialId, process.pid, nonce, seq);
        // Register the database name before `CREATE DATABASE` so a signal mid-creation still drops it.
        registry.trackDatabase(dbName);

        const creation = (async () => {
            await execBounded(adminPool, `CREATE DATABASE "${dbName}"`, 15_000);
            const pool = createPool({
                host: adminConfig.host,
                port: String(adminConfig.port),
                database: dbName,
                user: adminConfig.user,
                password: adminConfig.password,
                sslMode: adminConfig.sslMode,
                poolMax: "1",
            });
            try {
                await execBounded(pool, "CREATE EXTENSION IF NOT EXISTS vector SCHEMA public", 15_000);
            } catch (cause) {
                await pool.end().catch(() => undefined);
                throw cause;
            }
            return { dbName, pool };
        })();

        inFlightCreations.add(creation);
        try {
            return await creation;
        } finally {
            inFlightCreations.delete(creation);
        }
    };

    return ok({
        adminConfig,
        createTrialDatabase,
        dropTrialDatabase,
        close() {
            if (closePromise !== null) return closePromise;
            closePromise = (async () => {
                if (inFlightCreations.size > 0) {
                    await Promise.allSettled([...inFlightCreations]);
                }
                const endAdminPool = (): Promise<void> =>
                    adminPool.end().catch((cause: unknown) => {
                        registry.recordCleanupFailure(`close admin pool: ${describeCause(cause)}`);
                    });
                // The removal of the container cuts each open connection, and the pool then throws. An external
                // server needs the pool until the last trial database is gone.
                if (ephemeral) await endAdminPool();
                await registry.teardown(dropTrialDatabase);
                if (!ephemeral) await endAdminPool();
            })();
            return closePromise;
        },
    });
}
