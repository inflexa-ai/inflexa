import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

import { createPool } from "@inflexa-ai/harness";
import { type Result, ok, err } from "neverthrow";
import { z } from "zod";
import type { PostgresSettings } from "../../api/machine.ts";
import {
    ensurePostgresConnection,
    ensureRuntime,
    ownPostgresPassword,
    passwordNotSaved,
    readConfig,
    resolveConnectionMode,
    resolvePostgresAddress,
    type Config,
} from "../../lib/config.ts";
import { capture, ENGINE_QUERY_TIMEOUT_MS, type ContainerRuntime, type CaptureResult } from "../../lib/container.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { messageOf } from "../../lib/cause.ts";
import { isAsciiDigits, mentionsAny } from "../../lib/text.ts";
import {
    DEFAULT_IMAGE,
    type PostgresAddress,
    type PostgresConnection,
    type PostgresError,
    type ProvisionOutcome,
    type SetupOptions,
} from "./postgres_types.ts";
import { POSTGRES_CONTAINER_NAME, composeUp, writeComposeFile } from "./compose.ts";

// `inflexa setup` provisions a Postgres + pgvector container alongside the existing
// CLIProxyAPI proxy via Docker Compose. Both services share the `inflexa` network so
// inter-container communication uses service names (`inflexa-postgres:5432`). The
// compose file is generated into the CLI's data dir and managed by the compose
// lifecycle helpers in modules/infra/compose.ts.
//
// The pgvector self-install is one idempotent statement — `CREATE EXTENSION IF NOT
// EXISTS vector` — run at every gate (setup-time AND launch-time). It is itself the
// probe and the install in one step; no separate "is installed?" check.
//
// Postgres is `restart: unless-stopped` (via compose) and outlives a CLI session,
// matching the proxy. The gate auto-starts a stopped container and auto-provisions
// a missing one — best UX: the user's first `inflexa` invocation is a complete path
// to a working substrate.

const VECTOR_SQL = "CREATE EXTENSION IF NOT EXISTS vector";

// --- readiness + vector self-install ---------------------------------------

const READY_POLL_INTERVAL_MS = 500;
const READY_POLL_TIMEOUT_MS = 30_000;
// One exit during a first start is possible on a small machine, so a single restart is not yet a loop.
// The second restart lands a second or two after the first, so the margin costs almost nothing.
const CRASH_LOOP_RESTARTS = 2;
const LOG_TAIL_LINES = 20;

/**
 * The engine's count of policy restarts for the Postgres container, or `null` when it is unknown — the
 * container does not exist yet, the engine is unreachable, or the engine reports no such field. Unknown
 * is in-band, not an error: the caller then keeps its plain timeout path.
 */
async function readRestartCount(rt: ContainerRuntime): Promise<number | null> {
    const { code, stdout } = await capture(rt, ["container", "inspect", "--format", "{{.RestartCount}}", POSTGRES_CONTAINER_NAME]);
    if (code !== 0) return null;
    const text = stdout.trim();
    return isAsciiDigits(text) ? Number(text) : null;
}

/**
 * The last lines of the Postgres container log as an indented message block, or `""` when the engine
 * cannot give them — a failed `logs` call must never hide the diagnosis it was meant to decorate. Both
 * streams are read, because the image's entrypoint writes the `initdb` failure to stderr. They are
 * joined stream by stream, so the order ACROSS the two streams is lost; for a 20-line tail whose job is
 * to show one fatal line, that is acceptable.
 */
async function logTailBlock(rt: ContainerRuntime): Promise<string> {
    const { code, stdout, stderr } = await capture(rt, ["logs", "--tail", String(LOG_TAIL_LINES), POSTGRES_CONTAINER_NAME]);
    if (code !== 0) return "";
    const lines = [stdout, stderr].flatMap((stream) => stream.split("\n")).filter((line) => line.trim() !== "");
    if (lines.length === 0) return "";
    return `\n  Last lines of the container log:\n${lines.map((line) => `    ${line}`).join("\n")}`;
}

/**
 * Poll `pg_isready` inside the container until it succeeds, the container proves to be in a restart loop,
 * or the timeout expires. 30s is generous for first-boot init (the image runs `initdb` on a fresh data dir).
 *
 * A restart loop is detected from the engine's restart COUNT, read after every failed poll:
 * - The count, not the status. In a loop the status moves between `running`, `exited`, and `restarting`,
 *   and a 500ms poll can read `running` every time. The count only rises.
 * - A RISE, not a value. The count lasts for the life of the container, so a container that the engine
 *   restarted once last month is healthy today. The first good read is the baseline, and only a rise
 *   above it during this wait counts.
 * - A rise of {@link CRASH_LOOP_RESTARTS}, not of 1 — see the constant.
 *
 * A healthy first boot never raises the count: the image's two-phase startup restarts the SERVER inside
 * the container, not the container. An engine that reports no count degrades to the plain timeout.
 *
 * Both failures carry the tail of the container log, because the cause (for example `initdb` failing to
 * `chmod` its data directory) is only there — without it a restart loop reads as a slow start.
 */
export async function waitForReady(rt: ContainerRuntime, conn: PostgresAddress): Promise<Result<void, PostgresError>> {
    const deadline = Date.now() + READY_POLL_TIMEOUT_MS;
    let lastStderr = "";
    let baselineRestarts: number | null = null;
    while (Date.now() < deadline) {
        const { code, stderr } = await capture(rt, ["exec", POSTGRES_CONTAINER_NAME, "pg_isready", "-U", conn.user, "-d", conn.database]);
        if (code === 0) return ok(undefined);
        lastStderr = stderr.trim();

        const restarts = await readRestartCount(rt);
        if (restarts !== null) {
            baselineRestarts ??= restarts;
            if (restarts - baselineRestarts >= CRASH_LOOP_RESTARTS) {
                return err({
                    type: "container_crash_loop",
                    message: `The Postgres container keeps restarting, so it cannot become ready.${await logTailBlock(rt)}\n  See the full log with \`${rt.bin} logs ${POSTGRES_CONTAINER_NAME}\`.`,
                });
            }
        }
        await Promise.sleep(READY_POLL_INTERVAL_MS);
    }
    return err({
        type: "ready_timeout",
        message: `Postgres did not become ready within ${READY_POLL_TIMEOUT_MS / 1000}s.${lastStderr ? `\n  ${lastStderr}` : ""}${await logTailBlock(rt)}\n  Check ${rt.label} logs with \`${rt.bin} logs ${POSTGRES_CONTAINER_NAME}\`.`,
    });
}

const VECTOR_RETRY_INTERVAL_MS = 1000;
const VECTOR_RETRY_TIMEOUT_MS = 30_000;

/** The lowercase phrases of a psql error that mean the server is not ready yet: a retry can pass. */
const TRANSIENT_CONNECTION_STDERR = ["terminating connection", "server closed the connection", "connection to server was lost", "could not connect"];
/** The lowercase phrases of a psql error that mean the image has no pgvector files. */
const MISSING_EXTENSION_STDERR = ['extension "vector" does not exist', "could not open extension control file"];
/** The lowercase phrases of a psql error that mean the user lacks the privilege to create the extension. */
const PRIVILEGE_STDERR = ["permission denied", "must be superuser"];

/** The maintenance database of each cluster that the image makes: the one database that exists before the configured one. */
const MAINTENANCE_DATABASE = "postgres";

/**
 * Make the configured database when the cluster does not hold it. `POSTGRES_DB` acts only when the image runs `initdb`
 * on an empty data dir, thus a config that names a new database on a cluster with data gets no database from the image.
 * Both statements run in the maintenance database, through the same `psql` of the container as the vector install.
 *
 * The `pg_isready` poll can pass in the first phase of a first start, before the entrypoint makes `POSTGRES_DB`. Thus
 * a lost connection is retried, and "already exists" from a `CREATE DATABASE` that came second is a success.
 */
export async function ensureDatabase(rt: ContainerRuntime, conn: PostgresAddress): Promise<Result<void, PostgresError>> {
    const literal = conn.database.replaceAll("'", "''");
    const identifier = conn.database.replaceAll('"', '""');
    const psql = (sql: string): Promise<CaptureResult> =>
        capture(rt, ["exec", POSTGRES_CONTAINER_NAME, "psql", "-U", conn.user, "-d", MAINTENANCE_DATABASE, "-tA", "-c", sql]);
    const deadline = Date.now() + VECTOR_RETRY_TIMEOUT_MS;
    let stderr = "";
    while (Date.now() < deadline) {
        const found = await psql(`SELECT 1 FROM pg_database WHERE datname = '${literal}'`);
        if (found.code === 0 && found.stdout.trim() === "1") return ok(undefined);
        if (found.code === 0) {
            const made = await psql(`CREATE DATABASE "${identifier}"`);
            if (made.code === 0 || made.stderr.includes("already exists")) return ok(undefined);
            stderr = made.stderr.trim();
        } else {
            stderr = found.stderr.trim();
        }
        if (!mentionsAny(stderr, TRANSIENT_CONNECTION_STDERR)) break;
        await Promise.sleep(VECTOR_RETRY_INTERVAL_MS);
    }
    return err({
        type: "database_create_failed",
        message: `Failed to make the database \`${conn.database}\` for the user \`${conn.user}\`.\n  ${stderr}`,
    });
}

/**
 * Run `CREATE EXTENSION IF NOT EXISTS vector` via the image's bundled `psql`.
 * This single idempotent statement is both the probe and the install.
 *
 * Retries on transient connection failures: the PG Docker entrypoint runs a
 * two-phase startup (temp init server → fast shutdown → real server). Our
 * `pg_isready` poll can succeed during phase 1, so `CREATE EXTENSION` may
 * hit the fast-shutdown window and get `FATAL: terminating connection due to
 * administrator command`. The retry absorbs this — once the real server is
 * up, the next attempt succeeds.
 */
export async function ensureVectorExtension(rt: ContainerRuntime, conn: PostgresAddress): Promise<Result<void, PostgresError>> {
    const deadline = Date.now() + VECTOR_RETRY_TIMEOUT_MS;
    let lastResult: CaptureResult | null = null;

    while (Date.now() < deadline) {
        const result: CaptureResult = await capture(rt, ["exec", POSTGRES_CONTAINER_NAME, "psql", "-U", conn.user, "-d", conn.database, "-c", VECTOR_SQL]);
        if (result.code === 0) return ok(undefined);

        lastResult = result;
        const stderr = result.stderr.trim();

        // Transient: the init-phase fast shutdown killed our connection, or the
        // server isn't accepting connections yet after restart. Retry.
        if (mentionsAny(stderr, TRANSIENT_CONNECTION_STDERR)) {
            await Promise.sleep(VECTOR_RETRY_INTERVAL_MS);
            continue;
        }

        // Permanent: the extension files are missing from the image.
        if (mentionsAny(stderr, MISSING_EXTENSION_STDERR)) {
            return err({
                type: "vector_install_failed",
                message: `The pgvector extension is not available in the image ${DEFAULT_IMAGE}.\n  Re-pull with \`inflexa setup --force\`.\n  ${stderr}`,
            });
        }
        // Permanent: privilege issue.
        if (mentionsAny(stderr, PRIVILEGE_STDERR)) {
            return err({
                type: "vector_install_failed",
                message: `Failed to install the vector extension — the configured user lacks superuser privilege.\n  Grant CREATEDB/SUPERUSER to \`${conn.user}\`, or run this SQL as a superuser:\n  ${VECTOR_SQL};\n  ${stderr}`,
            });
        }

        // Unknown failure — retry in case it's transient.
        await Promise.sleep(VECTOR_RETRY_INTERVAL_MS);
    }

    const stderr = lastResult?.stderr.trim() ?? "";
    return err({
        type: "vector_install_failed",
        message: `Failed to install the vector extension after ${VECTOR_RETRY_TIMEOUT_MS / 1000}s of retries.\n  ${stderr}`,
    });
}

// --- setup-time orchestration ----------------------------------------------

/**
 * Provision Postgres as part of `inflexa setup`. The compose file is generated
 * and `compose up -d` is run by the caller (modules/infra/setup.ts) — this
 * function handles the Postgres-specific post-start steps: readiness wait, the
 * configured database, and pgvector self-install. Returns `skipped_disabled` when `--no-postgres`.
 */
export async function provisionPostgres(options: SetupOptions): Promise<Result<ProvisionOutcome, PostgresError>> {
    const conn = resolvePostgresAddress();

    if (!options.postgres) return ok({ kind: "skipped_disabled", conn });

    const rtResult = await ensureRuntime();
    if (rtResult.isErr()) {
        return err({ type: "runtime_not_ready", message: rtResult.error.message });
    }
    const rt = rtResult.value;

    if (!options.start) return ok({ kind: "skipped_no_start", conn });

    const readyResult2 = await waitForReady(rt, conn);
    if (readyResult2.isErr()) return err(readyResult2.error);

    const databaseResult = await ensureDatabase(rt, conn);
    if (databaseResult.isErr()) return err(databaseResult.error);

    const vectorResult = await ensureVectorExtension(rt, conn);
    if (vectorResult.isErr()) return err(vectorResult.error);

    return ok({ kind: "provisioned", conn });
}

// --- self-healing launch-time gate -----------------------------------------

/**
 * The self-healing launch-time gate. Transparently provisions the substrate:
 * generates the compose file if missing, runs `compose up -d`, waits for ready,
 * makes the configured database, and runs the pgvector self-install. A first-time user running `inflexa` with
 * no prior `inflexa setup` reaches a working Postgres without an explicit setup
 * step.
 */
export async function ensurePostgresReady(): Promise<Result<void, PostgresError>> {
    const rtResult = await ensureRuntime();
    if (rtResult.isErr()) {
        return err({ type: "runtime_not_ready", message: rtResult.error.message });
    }
    const rt = rtResult.value;

    const connection = ensurePostgresConnection();
    if (connection.isErr()) return err({ type: "password_not_saved", message: passwordNotSaved(connection.error) });
    const conn = connection.value;

    // Compose up starts what is not running, and recreates a container whose configuration changed. Regenerate the compose file
    // from current config first: the file the engine executes and the mount-source guard composeUp runs
    // then derive from the same connection mode in the same invocation, so a file left on disk under an
    // earlier mode cannot out-drift the guard.
    const mode = resolveConnectionMode();
    const composeWriteErr = writeComposeFile(conn, mode).match(
        () => null,
        (e) => e,
    );
    if (composeWriteErr) return err(composeWriteErr);

    // composeUp runs the mount-source integrity guard for this mode before the engine — the same seam
    // every compose-up path shares, so this gate needs no guard of its own.
    console.log("  Starting inflexa containers…");
    const upResult = await composeUp(rt, mode);
    if (upResult.isErr()) return err(upResult.error);

    console.log("  Waiting for Postgres to be ready…");
    const readyResult2 = await waitForReady(rt, conn);
    if (readyResult2.isErr()) return err(readyResult2.error);

    const databaseResult = await ensureDatabase(rt, conn);
    if (databaseResult.isErr()) return err(databaseResult.error);

    const vectorResult = await ensureVectorExtension(rt, conn);
    if (vectorResult.isErr()) return err(vectorResult.error);
    return ok(undefined);
}

// --- the login --------------------------------------------------------------

/** How long {@link ensurePostgresLogin} waits for a Postgres that takes no connection yet, and how often it tries. */
const LOGIN_RETRY_TIMEOUT_MS = 30_000;
const LOGIN_RETRY_INTERVAL_MS = 500;

/** The iterations of a SCRAM verifier, the default of Postgres (`scram_iterations`). */
const SCRAM_ITERATIONS = 4096;

/** The SQLSTATE of a Postgres that refuses the password of a login. */
const INVALID_PASSWORD = "28P01";

/** What {@link ensurePostgresLogin} does at the database. Tests replace each one, because no cli test runs a container. */
export type PostgresLoginOpts = {
    /** One login through the published port. The err value is the SQLSTATE of Postgres or the code of the socket, and the message. */
    readonly login: (conn: PostgresConnection) => Promise<Result<void, { code: string | undefined; message: string }>>;
};

/**
 * True for a SQLSTATE, the answer of a Postgres that runs. A code of the socket starts with `E`, and a lost connection
 * has none. `57P03` says that Postgres starts now.
 */
function isAnswer(code: string | undefined): boolean {
    return code !== undefined && !code.startsWith("E") && code !== "57P03";
}

/** The production {@link PostgresLoginOpts}. */
export const DEFAULT_POSTGRES_LOGIN_OPTS: PostgresLoginOpts = { login };

async function login(conn: PostgresConnection): Promise<Result<void, { code: string | undefined; message: string }>> {
    const pool = createPool({ ...conn, port: String(conn.port), sslMode: "disable", poolMax: "1" });
    try {
        await pool.query("SELECT 1");
        return ok(undefined);
    } catch (cause) {
        const { code } = z
            .object({ code: z.string().optional().catch(undefined) })
            .catch({ code: undefined })
            .parse(cause);
        return err({ code, message: messageOf(cause) });
    } finally {
        await pool.end().catch(() => undefined);
    }
}

/**
 * The SCRAM-SHA-256 verifier of `password` (RFC 5803), in the form that `ALTER ROLE` stores as it is. Thus no statement,
 * no log, and no error of Postgres holds the password.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
    const salted = pbkdf2Sync(password.normalize("NFKC"), salt, SCRAM_ITERATIONS, 32, "sha256");
    const keyOf = (name: string): Buffer => createHmac("sha256", salted).update(name).digest();
    const stored = createHash("sha256").update(keyOf("Client Key")).digest("base64");
    return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${stored}:${keyOf("Server Key").toString("base64")}`;
}

/**
 * The connection of this installation, after a login that proves its password. When Postgres refuses the password, the
 * role gets it first. The caller holds the runtime lock, because a server that uses the database would lose its login,
 * and the config is read here, because an earlier start can have written another password before this one took the lock.
 *
 * The config holds the password before this step, and `psql` in the container needs none. Thus a boot that stops at any
 * point leaves nothing to undo, and the next boot does the same check again. The change also applies a password that the
 * person set in the config of an existing database, which `POSTGRES_PASSWORD` does not do.
 */
export async function ensurePostgresLogin(opts: PostgresLoginOpts = DEFAULT_POSTGRES_LOGIN_OPTS): Promise<Result<PostgresConnection, PostgresError>> {
    const connection = ensurePostgresConnection();
    if (connection.isErr()) return err({ type: "password_not_saved", message: passwordNotSaved(connection.error) });
    const conn = connection.value;
    const attempt = async (): ReturnType<PostgresLoginOpts["login"]> => {
        const deadline = Date.now() + LOGIN_RETRY_TIMEOUT_MS;
        for (;;) {
            const result = await opts.login(conn);
            if (result.isOk() || isAnswer(result.error.code) || Date.now() >= deadline) return result;
            await Promise.sleep(LOGIN_RETRY_INTERVAL_MS);
        }
    };
    const failed = (reason: string): Result<never, PostgresError> =>
        err({
            type: "login_failed",
            message: `Could not sign in to Postgres at ${conn.host}:${conn.port} as \`${conn.user}\` with the password of ${env.configPath}.\n  ${reason}`,
        });

    const first = await attempt();
    if (first.isOk()) return ok(conn);
    if (first.error.code !== INVALID_PASSWORD) return failed(first.error.message);

    const rt = await ensureRuntime();
    if (rt.isErr()) return err({ type: "runtime_not_ready", message: rt.error.message });
    const role = conn.user.replaceAll('"', '""');
    // The default verbosity of `psql` adds an excerpt of the statement to an error, and the excerpt can hold the verifier.
    const variables = ["-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=terse"];
    const changed = await capture(
        rt.value,
        ["exec", "-i", POSTGRES_CONTAINER_NAME, "psql", "-X", "-q", ...variables, "-U", conn.user, "-d", MAINTENANCE_DATABASE],
        { input: `ALTER ROLE "${role}" PASSWORD '${scramVerifier(conn.password)}';\n`, timeoutMs: ENGINE_QUERY_TIMEOUT_MS },
    );
    if (changed.code !== 0) return failed(changed.stderr.trim());
    getLogger("postgres").info("Postgres has the password of the config now.");
    return (await attempt()).map(() => conn).orElse((e) => failed(e.message));
}

/** The resolved Postgres address of `config`: the body says only if the config holds a password. */
export function postgresSettings(config: Config = readConfig()): PostgresSettings {
    return { ...resolvePostgresAddress(), passwordSet: ownPostgresPassword(config.postgres?.password) !== undefined };
}
