import { closeSync, copyFileSync, existsSync, fstatSync, openSync, readSync, statSync, truncateSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

import type { Subprocess } from "bun";
import type { Hono } from "hono";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import pkg from "../../package.json";
import { API_VERSION, type ServerBootState, type ServerDiscovery, type ShutdownMode } from "../api/server.ts";
import { readServerDiscovery, serverBaseUrl } from "../client/api.ts";
import { DEFAULT_ENSURE_SERVER_OPTS, describeServerError, discoveryProcess, lookupServer, SERVER_STOP_WAIT_MS, waitForServer } from "../client/server.ts";
import { readLogRange } from "../client/commands/server.ts";
import { db } from "../db/primary.ts";
import { DEFAULT_AGENT_PATH_OPTS, prunePreviews } from "../modules/harness/artifact_open.ts";
import { sweepLegacyInputs } from "../modules/project/legacy_inputs.ts";
import { describeCause } from "../lib/cause.ts";
import { fail } from "../lib/cli.ts";
import { selfInvocation } from "../lib/self_invocation.ts";
import { SERVE_AFTER_PID_FLAG, SERVE_AFTER_START_FLAG, SERVE_DETACHED_CHILD_FLAG } from "../lib/child_flags.ts";
import { readConfig } from "../lib/config.ts";
import { env, fsPoolSize, LOOPBACK_HOST, printable, serverChildEnv, visibleText } from "../lib/env.ts";
import { errnoCode, mkdirResult, READ_NO_FOLLOW_FLAGS, renameResult, rmResult, statResult, unlinkResult, writeFileResult, type FsError } from "../lib/fs.ts";
import { foreignHost, isProcessAlive, ownProcessIdentity, type ProcessIdentity } from "../lib/lock.ts";
import { getLogger } from "../lib/log.ts";
import { launcherNoticeOf } from "../lib/mcp_launcher.ts";
import { onShutdown, setSignalStop, shutdown, shutdownStarted, SIGINT_EXIT_CODE } from "../lib/shutdown.ts";
import { runEvery } from "../lib/timer.ts";
import { watchAnalysisActivity } from "../modules/analysis/activity.ts";
import { mcpRecordsOf } from "../modules/customization/catalog.ts";
import { watchPendingFlush } from "../modules/libs/store.ts";
import { ownInstall, stableExecutable } from "../modules/update/channel.ts";
import { buildApp } from "./app.ts";
import { bootServerRuntime, createServerBoot, DEFAULT_SERVER_BOOT_OPTS } from "./boot.ts";
import { createDataReader } from "./data_reader.ts";
import { BROWSER_SESSION_LIMIT, createBrowserSessionStore, type BrowserSessionStore } from "./browser_session.ts";
import { trashTombstonesAtStart } from "./source_queue.ts";
import type { ServerEnv } from "./http.ts";
import { planTextCleanup, stopTextCleanup } from "./text_cleanup.ts";
import { createServerLifecycle, DEFAULT_SERVER_LIFECYCLE_OPTS, type Successor } from "./lifecycle.ts";
import { createSetupService, watchSetupRun } from "./setup.ts";

/**
 * The size at which the server log rotates. One old file (`<log>.1`) stays beside it, thus the two files hold
 * about twice this, plus what the server writes between two checks.
 */
export const SERVER_LOG_ROTATE_BYTES = 10 * 1024 * 1024;

/** How often a detached server measures its log. */
const SERVER_LOG_CHECK_MS = 60_000;

/** The options of the spawn of the detached server child. */
export type DetachedServerSpawnOptions = {
    /** The executable and the arguments of the detached child. */
    readonly cmd: string[];
    /** The working folder of the child: the home folder, so that the server holds no folder of the person open. */
    readonly cwd: string;
    /** The environment of the child, with the file pool size of the server. */
    readonly env: Record<string, string | undefined>;
    /** The child detaches from this process, thus it outlives the terminal of `serve --detach`. */
    readonly detached: true;
    /** The child reads no input. */
    readonly stdin: "ignore";
    /** The descriptor of the server log. */
    readonly stdout: number;
    /** The descriptor of the server log. */
    readonly stderr: number;
};

/**
 * What `inflexa server start` starts its child with. Tests replace it. The spawn starts a process of type `C`:
 * {@link spawnDetachedServer} reads only `unref` of it, thus a test gives a small stand-in for `C`.
 */
export type ServeDetachedOpts<C extends Pick<Subprocess, "unref"> = Subprocess> = {
    /** Start the detached child. It can throw, as `Bun.spawn` does. */
    readonly spawn: (options: DetachedServerSpawnOptions) => C;
};

/** The production {@link ServeDetachedOpts}. */
export const DEFAULT_SERVE_DETACHED_OPTS: ServeDetachedOpts = {
    spawn: (options) => Bun.spawn(options),
};

/**
 * The detached child of `inflexa server start`: the composition root of the local server. It runs in a session of its
 * own, and its stdout and stderr are the server log. It binds `127.0.0.1` on the fixed server port of
 * this build channel, writes the discovery file with a new bearer token, then boots the harness runtime behind
 * the routes. The process runs until `POST /api/v1/server/shutdown`, SIGINT, SIGTERM, or SIGHUP. Each of these
 * runs the shutdown hooks: the runtime shutdown and the provenance flush. Then the exit hooks remove the
 * discovery file and release the instance locks.
 *
 * The listener stays open until the exit: no new server can bind the port while this one still holds the
 * runtime lock, and the discovery file exists exactly while its process holds the port.
 */
export async function runServe(predecessor?: Predecessor): Promise<void> {
    const sessions = createBrowserSessionStore();
    if (predecessor !== undefined) {
        const waited = (await waitForPredecessor(predecessor, DEFAULT_PREDECESSOR_WAIT_OPTS)).match(
            (outcome) => outcome,
            (message) => fail(message),
        );
        if (waited === "stopping") return;
    }
    const startedAt = new Date();
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    const setup = createSetupService();
    const reader = createDataReader();
    const boot = createServerBoot(startedAt, {
        ...DEFAULT_SERVER_BOOT_OPTS,
        boot: (progress, startEngine) => bootServerRuntime(reader.ask, progress, startEngine),
        missingSetup: () => setup.missing(),
        postgresJob: () => setup.postgresJob(),
        onSettle: printBootOutcome,
    });
    const lifecycle = createServerLifecycle({
        ...DEFAULT_SERVER_LIFECYCLE_OPTS,
        // `lifecycle` is set before a stop can call this.
        exit: restartExit({
            restarting: () => lifecycle.restarting(),
            handOver: () => handOverSessions(sessionHandoverPath(env.serverFilePath), sessions),
            shutdown,
        }),
        startSuccessor: () => startRestartSuccessor(env.serverLogPath, DEFAULT_SERVE_DETACHED_OPTS, sessionHandoverPath(env.serverFilePath)),
    });
    setSignalStop((code) => lifecycle.stopForSignal(code));

    // The database opens, and each pending migration commits, before the bind: no client reads a schema that a
    // migration changes, and a failed migration binds no port and writes no discovery file.
    db().match(
        () => undefined,
        (e) =>
            fail(
                e.type === "migration_failed" || e.type === "schema_too_new"
                    ? e.message
                    : `Could not open the database ${printable(env.dbPath)} (${printable(describeCause(e.cause))}). Make the file readable, or move it away.`,
            ),
    );
    // A stop between the tombstone of a remove and the rename of its entry leaves the staged files of a removed item.
    // They move before the bind, thus no turn and no run mounts them (design decision 4).
    trashTombstonesAtStart().match(
        () => undefined,
        (e) =>
            fail(
                e.type === "tombstone_rename_failed"
                    ? `Could not move the staged files ${printable(e.entry)} of a removed item of source ${e.sourceId} to its trash. Make the folder ${printable(env.sourcesDir)} writable, then start Inflexa again.`
                    : `Could not read the removed items of the sources (${printable(describeCause(e.cause))}).`,
            ),
    );
    // Bind before the discovery file is written: a second server fails here, and it must not replace the file of
    // the server that holds the port.
    listen(buildApp({ token, boot, lifecycle, setup, sessions, reader }), env.serverPort).match(
        () => undefined,
        (e) => fail(describeBindFailure(e.cause)),
    );
    // After the bind: a different server that took the port in the gap of the restart must not cost the handover file.
    if (predecessor !== undefined) sessions.adopt(takeOverSessions(sessionHandoverPath(env.serverFilePath), predecessor));
    const discovery: ServerDiscovery = {
        pid: process.pid,
        port: env.serverPort,
        token,
        version: pkg.version,
        apiVersion: API_VERSION,
        startedAt: startedAt.toISOString(),
        channel: env.isDevelopment ? "development" : "production",
        machine: ownProcessIdentity().machine,
        host: ownProcessIdentity().host,
        processStart: ownProcessIdentity().start,
        install: ownInstall(),
    };
    const holder = readServerDiscovery().match(
        (record) => discoveryConflict(record, env.serverPort),
        (e) =>
            fail(
                `Cannot read the server discovery file ${printable(env.serverFilePath)}, thus its server is not known (${printable(describeCause(e.cause))}). ` +
                    `Make the file readable, or delete it.`,
            ),
    );
    if (holder !== null) {
        fail(
            `The discovery file ${printable(env.serverFilePath)} names a live Inflexa server on 127.0.0.1:${holder.port} (pid ${holder.pid}). ` +
                `Two servers must not share one discovery file. Stop that server with \`inflexa server stop\`, or give this server its own data home (an absolute XDG_DATA_HOME).`,
        );
    }
    writeServerDiscovery(env.serverFilePath, discovery).match(
        () => undefined,
        (e) => fail(`Could not write the server discovery file ${printable(env.serverFilePath)} (${printable(describeCause(e.cause))}).`),
    );
    // At exit, after the shutdown hooks released the runtime lock: a client that finds no file starts a new
    // server, and that server must find the lock free.
    process.on("exit", () => removeOwnDiscovery(env.serverFilePath));
    // The first hook of the stop, for each path to it: a client request, SIGINT, SIGTERM, or SIGHUP. Without
    // it the log of a detached server ends with no word of why or when the server stopped.
    onShutdown(() => {
        console.log(serverStopLine(lifecycle.stoppedBySignal() ? null : lifecycle.stopping(), process.pid, new Date()));
        return Promise.resolve();
    });

    // After the discovery check: before it, the container can belong to a live server of the same stack.
    reader.removeLeftover();
    onShutdown(() => reader.stop());

    // The activity time of an analysis, which the list shows and sorts by: a run start, a run end, and an
    // input change raise it.
    const stopAnalysisActivity = watchAnalysisActivity();
    onShutdown(() => {
        stopAnalysisActivity();
        return Promise.resolve();
    });
    // The previews of a past session go in the background: a client of this start makes new ones.
    void prunePreviews(DEFAULT_AGENT_PATH_OPTS);
    planTextCleanup(boot);
    onShutdown(() => {
        stopTextCleanup();
        return Promise.resolve();
    });
    // The old input trees of the marked analyses move in the background, and each moved sibling joins the view.
    void sweepLegacyInputs();
    // The 10-second flush gate of the pending store adds runs here, not in a client: an agent add can
    // wait while no TUI runs.
    const stopPendingFlush = watchPendingFlush();
    onShutdown(() => {
        stopPendingFlush();
        return Promise.resolve();
    });
    // A boot that waited for an `inflexa setup` run starts again when the run ends, also after a kill of the run.
    const stopSetupRunWatch = watchSetupRun(boot, setup);
    onShutdown(() => {
        stopSetupRunWatch();
        return Promise.resolve();
    });
    const stopLogBound = boundServerLog(env.serverLogPath);
    onShutdown(() => {
        stopLogBound();
        return Promise.resolve();
    });

    // src/index.ts leaves SIGINT to each command. For the server, SIGINT is the stop. A second SIGINT while the
    // shutdown hooks drain exits at once.
    let interrupted = false;
    process.on("SIGINT", () => {
        if (interrupted) process.exit(SIGINT_EXIT_CODE);
        interrupted = true;
        lifecycle.stopForSignal(SIGINT_EXIT_CODE);
    });

    // The command of a user can hold a secret, thus the log has the name of the server only.
    for (const { name } of launcherNotices())
        getLogger("server").warn({ server: name }, "an MCP server runs with a launcher setting that a registry entry must not set; `inflexa mcp ls` shows it");

    const url = serverBaseUrl(env.serverPort);
    // The requested size, not the measured one: the runtime clamps the value, and it gives no reader of its pool.
    const pool = fsPoolSize() ?? "default";
    console.log(
        `Inflexa server ${pkg.version} at ${url}, pid ${process.pid}, file pool ${pool}, started ${startedAt.toISOString()}. \`inflexa server stop\` stops it.`,
    );
    await boot.start();
}

/**
 * `inflexa server start`: start the server as a detached child, wait until it answers, and exit. The child
 * runs in a new session, thus the close of the terminal does not stop it, and its stdout and stderr go to the
 * server log. When a server already answers, this starts none.
 */
export async function runServeDetached(serveOpts: ServeDetachedOpts): Promise<void> {
    const opts = DEFAULT_ENSURE_SERVER_OPTS;
    const found = (await lookupServer(opts)).match(
        (lookup) => lookup,
        (e) => fail(describeServerError(e)),
    );
    if (found.kind === "answering") {
        console.log(`An Inflexa server already runs: pid ${found.discovery.pid}, port ${found.discovery.port}.`);
        return;
    }

    // No server writes the log now, thus the rotation before the start loses no line.
    rotateServerLog(env.serverLogPath, SERVER_LOG_ROTATE_BYTES).match(
        () => undefined,
        (e) => console.error(`Could not rotate the server log ${env.serverLogPath} (${describeCause(e.cause)}). The start continues.`),
    );
    const logStart = statResult(env.serverLogPath, "measure the server log").match(
        (stats) => stats.size,
        () => 0,
    );
    const child = spawnDetachedServer(env.serverLogPath, serveOpts).match(
        (c) => c,
        (e) => fail(`Could not start the Inflexa server (${describeCause(e.cause)}). See its log: ${env.serverLogPath}`),
    );
    let exitCode: number | null = null;
    void child.exited.then((code) => {
        exitCode = code;
    });

    const answered = await waitForServer(opts, () => (exitCode === null ? null : startFailureReason(env.serverLogPath, logStart, exitCode)));
    answered.match(
        (server) => console.log(`Inflexa server started: pid ${server.discovery.pid}, port ${server.discovery.port}.\n  Log: ${env.serverLogPath}`),
        (e) => fail(describeServerError(e)),
    );
    const notices = launcherNotices().map(({ line }) => line);
    tellLauncherNotices(`${env.serverFilePath}.launchers-told`, notices, { isTerminal: process.stderr.isTTY, write: (line) => console.error(line) });
}

/** Each MCP server of the config that `launcherNoticeOf` has a line for. */
function launcherNotices(): { readonly name: string; readonly line: string }[] {
    return mcpRecordsOf(readConfig()).flatMap((record) => {
        const line = "entry" in record ? launcherNoticeOf(record.name, record.entry) : null;
        return line === null ? [] : [{ name: record.name, line }];
    });
}

/**
 * Print `notices` at the first start of a server in a terminal, and never again: `inflexa mcp ls` and the server log keep
 * them. The file at `toldPath` is the record. A start with no terminal, for example from the TUI, leaves the record open.
 */
export function tellLauncherNotices(
    toldPath: string,
    notices: readonly string[],
    opts: { readonly isTerminal: boolean; readonly write: (line: string) => void },
): void {
    if (!opts.isTerminal || existsSync(toldPath)) return;
    for (const notice of notices) opts.write(visibleText(notice));
    writeFileResult(toldPath, "", "record the notices of the MCP servers", { mode: 0o600, flag: "wx" }).match(
        () => undefined,
        (e) => getLogger("server").warn({ err: e.cause, path: toldPath }, "could not record the notices of the MCP servers"),
    );
}

/** The start of the line that divides the output of two detached servers in the log. */
const SERVER_LOG_HEADER = "--- inflexa server ";

/** The most bytes of the server log that a start error quotes. */
const START_FAILURE_BYTES = 4096;

/**
 * Why the detached child stopped during its start: what it wrote to the log after the byte `from`, without the header
 * of {@link spawnDetachedServer}, or its exit code when it wrote nothing.
 */
export function startFailureReason(logPath: string, from: number, exitCode: number): string {
    const chunks: Buffer[] = [];
    // A log that does not read leaves the exit code as the reason.
    statResult(logPath, "measure the server log")
        .andThen(({ size }) => readLogRange(logPath, Math.max(from, size - START_FAILURE_BYTES), size, (bytes) => chunks.push(bytes)))
        .unwrapOr(undefined);
    const said = Buffer.concat(chunks)
        .toString("utf8")
        .split("\n")
        .filter((line) => !line.startsWith(SERVER_LOG_HEADER))
        .map(visibleText)
        .join("\n")
        .trim();
    if (said === "") return `the server exited with code ${exitCode} during its start`;
    // The start error puts its own period after the reason.
    return said.endsWith(".") ? said.slice(0, -1) : said;
}

/**
 * The server process that a restart replaces, as its successor knows it: the predecessor gives its pid and its start
 * token on the argv of the successor. The successor cannot read the token itself, because the predecessor can exit
 * before the successor starts to wait.
 */
export type Predecessor = Pick<ProcessIdentity, "pid" | "start">;

/** What the successor of a restart reads while it waits for its predecessor. Tests replace each one. */
export type PredecessorWaitOpts = {
    /** Whether the process of `predecessor` lives. */
    readonly isAlive: (predecessor: Predecessor) => boolean;
    /** Whether a stop signal started the shutdown of this process. */
    readonly stopping: () => boolean;
    readonly now: () => number;
    readonly sleep: (ms: number) => Promise<void>;
    readonly limitMs: number;
    readonly pollMs: number;
};

/** The production {@link PredecessorWaitOpts}: the stop limit of a drain, and a look each 200 ms. */
export const DEFAULT_PREDECESSOR_WAIT_OPTS: PredecessorWaitOpts = {
    // The successor runs on the machine of its predecessor, thus the record names no different machine.
    isAlive: (predecessor) => isProcessAlive({ ...predecessor, machine: null, host: null }),
    stopping: shutdownStarted,
    now: Date.now,
    sleep: (ms) => Promise.sleep(ms),
    limitMs: SERVER_STOP_WAIT_MS.drain,
    pollMs: 200,
};

/**
 * Wait until the process of `predecessor` exits: the successor of a restart binds the port, writes the discovery file,
 * and takes the runtime lock only after the exit of its predecessor. The start token makes a reused pid read as an exit.
 * A predecessor that lives past the limit gives the message, because a second server must not share the data home. A
 * stop signal that this process handled during the wait gives `stopping`: its shutdown runs, and it must not bind the
 * port. A signal that this process handles later stops the new server. A predecessor that cancels the restart kills this
 * process before its own exit ({@link startRestartSuccessor}).
 */
export async function waitForPredecessor(predecessor: Predecessor, opts: PredecessorWaitOpts): Promise<Result<"exited" | "stopping", string>> {
    const deadline = opts.now() + opts.limitMs;
    while (!opts.stopping()) {
        if (!opts.isAlive(predecessor)) return ok("exited");
        if (opts.now() >= deadline) {
            return err(`The Inflexa server pid ${predecessor.pid} did not stop within ${opts.limitMs / 1000} s, thus its restart did not start a new server.`);
        }
        await opts.sleep(opts.pollMs);
    }
    return ok("stopping");
}

/**
 * Start the successor of a restart: a detached server that waits for the exit of this process, with the identity of
 * this process on its argv. The end of the successor (a stop or a signal that cancels the restart) kills it while it
 * waits, and deletes the session handover file at `handoverPath`, which the exit of this process can have written.
 */
export function startRestartSuccessor<C extends Pick<Subprocess, "unref" | "kill">>(
    logPath: string,
    serveOpts: ServeDetachedOpts<C>,
    handoverPath: string,
): Result<Successor, FsError> {
    return spawnDetachedServer(logPath, serveOpts, ownProcessIdentity()).map((child) => ({
        end: () => {
            // The exit of this process is the go of the successor to bind the port. A signal with a handler can run after
            // the successor saw that exit. SIGKILL has no handler, and a successor that waits has nothing to clean up.
            child.kill("SIGKILL");
            unlinkResult(handoverPath, "delete the session handover file").match(
                () => undefined,
                (e) => getLogger("server").warn({ err: e.cause, path: handoverPath }, "could not delete the session handover file"),
            );
        },
    }));
}

/**
 * The process exit of a server: the last step of a restart hands the browser sessions to the successor, after each chat
 * turn ended. A stop or a signal that cancels the restart ends the successor before it calls the exit again, thus that
 * exit writes no handover.
 */
export function restartExit(opts: {
    readonly restarting: () => boolean;
    readonly handOver: () => void;
    readonly shutdown: (code: number) => Promise<unknown>;
}): (code: number) => Promise<unknown> {
    return (code) => {
        if (opts.restarting()) opts.handOver();
        return opts.shutdown(code);
    };
}

/**
 * The line that the server log gets when the server starts to stop. `mode` is the stop that a client asked for,
 * or `null` when no client asked, thus a signal stops the process.
 */
export function serverStopLine(mode: ShutdownMode | null, pid: number, at: Date): string {
    const reason =
        mode === "drain"
            ? "a client asked for a stop that waits for the chat turns"
            : mode === "now"
              ? "a client asked for an immediate stop"
              : "the process got a stop signal";
    return `Inflexa server pid ${pid} stops at ${at.toISOString()}: ${reason}.`;
}

/** Bind `app` on `127.0.0.1:port`. Port 0 binds a free port that the OS picks; the server gives it as `port`. */
export function listen(app: Hono<ServerEnv>, port: number): Result<ReturnType<typeof Bun.serve>, { type: "bind_failed"; cause: unknown }> {
    try {
        return ok(Bun.serve({ hostname: LOOPBACK_HOST, port, fetch: app.fetch }));
    } catch (cause) {
        return err({ type: "bind_failed", cause });
    }
}

/** Write the discovery file `discovery` to `path`, private to the user (refer to {@link writePrivateJson}). */
export function writeServerDiscovery(path: string, discovery: ServerDiscovery): Result<void, FsError> {
    return writePrivateJson(path, discovery, "server discovery file");
}

/**
 * Write `value` as JSON to `path` with mode 0600, through a temporary file and a rename. A reader thus never sees a
 * part of the file, and the rename also replaces a file that a killed server left with a wider mode.
 */
function writePrivateJson(path: string, value: unknown, what: string): Result<void, FsError> {
    const temporary = `${path}.${process.pid}.tmp`;
    return mkdirResult(dirname(path), `make the folder of the ${what}`)
        .andThen(() => rmResult(temporary, `remove an old temporary ${what}`))
        .andThen(() => writeFileResult(temporary, `${JSON.stringify(value, null, 2)}\n`, `write the ${what}`, { mode: 0o600 }))
        .andThen(() => renameResult(temporary, path, `publish the ${what}`));
}

/** The largest session handover file that a successor reads. The limit of digests and a pid fit in less than 4 KiB. */
const SESSION_HANDOVER_MAX_BYTES = 16 * 1024;

/** The session handover file of a restart, beside the discovery file of the channel. */
export function sessionHandoverPath(discoveryPath: string): string {
    return `${discoveryPath}.sessions`;
}

/** The content of the session handover file: the pid of the server that wrote it, and the digest of each session secret. */
const sessionHandoverSchema = z.object({
    pid: z.number().int().positive(),
    /** The start token of the process (`processStartToken` of `lib/lock.ts`), or `null` when it is not known. */
    start: z.string().nullable(),
    digests: z.array(z.hash("sha256")).max(BROWSER_SESSION_LIMIT),
});

/**
 * The last step of a restart: write the digest of each browser session for the successor, then end the sessions of
 * this process. The file holds no secret: a digest gives no access, because the server compares the digest of the
 * secret that a cookie presents. A write that fails costs each browser a new sign-in, thus it is a log line only.
 */
export function handOverSessions(path: string, sessions: Pick<BrowserSessionStore, "digests" | "clear">): void {
    writePrivateJson(path, { pid: process.pid, start: ownProcessIdentity().start, digests: sessions.digests() }, "session handover file").match(
        () => undefined,
        (e) => getLogger("server").warn({ err: e.cause, path }, "could not hand the browser sessions to the successor"),
    );
    sessions.clear();
}

/**
 * The session digests that `predecessor` handed over. The file is read one time: it is deleted at the read,
 * also when its content is not valid. A file of a different server, a file that does not parse, and no file give no
 * session.
 */
export function takeOverSessions(path: string, predecessor: Predecessor): string[] {
    const text = readHandoverFile(path).match(
        (read) => read,
        (e) => {
            // No file is a normal case: the predecessor wrote none, for example after a write that failed and logged.
            if (errnoCode(e.cause) !== "ENOENT") getLogger("server").warn({ err: e.cause, path }, "could not read the session handover file");
            return null;
        },
    );
    unlinkResult(path, "delete the session handover file").match(
        () => undefined,
        (e) => getLogger("server").warn({ err: e.cause, path }, "could not delete the session handover file"),
    );
    if (text === null) return [];
    const handover = JSON.parseWith(text, sessionHandoverSchema);
    // The pid and the start token: a stale file of a different process with a reused pid gives no session.
    return handover !== null && handover.pid === predecessor.pid && handover.start === predecessor.start ? handover.digests : [];
}

/**
 * The text of the handover file at `path`, or `null` when it is not a regular file of at most
 * {@link SESSION_HANDOVER_MAX_BYTES}: no valid handover is larger, and a large file would stall the start of the
 * successor. A link, a FIFO, or a device is no handover.
 */
function readHandoverFile(path: string): Result<string | null, FsError> {
    let fd: number | undefined;
    try {
        fd = openSync(path, READ_NO_FOLLOW_FLAGS);
        const entry = fstatSync(fd);
        if (!entry.isFile() || entry.size > SESSION_HANDOVER_MAX_BYTES) return ok(null);
        const bytes = Buffer.alloc(entry.size);
        const read = readSync(fd, bytes, 0, entry.size, 0);
        return ok(bytes.toString("utf8", 0, read));
    } catch (cause) {
        return err({ type: "io_failed", op: "read the session handover file", cause });
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** Remove the discovery file at `path` when it names this process. A sync exit hook has nothing to report a failure to. */
function removeOwnDiscovery(path: string): void {
    if (readServerDiscovery(path).unwrapOr(null)?.pid !== process.pid) return;
    rmResult(path, "remove the server discovery file").match(
        () => undefined,
        () => undefined,
    );
}

/** `holder` when it names a live server of this host other than this process, else `null`. */
function liveOtherServer(holder: ServerDiscovery | null): ServerDiscovery | null {
    if (holder === null || holder.pid === process.pid) return null;
    const owner = discoveryProcess(holder);
    return foreignHost(owner) === null && isProcessAlive(owner) ? holder : null;
}

/**
 * The live server whose discovery file a write by this process on `port` would replace, else `null`. Two servers of one
 * data root bind different ports when INFLEXA_SERVER_PORT differs, thus the bind does not stop the second one. The bind
 * on `port` succeeded before this check, thus a record on that port is stale, also when its pid now names a different
 * process. The check is a refusal of a wrong setup, not a lock: two starts at the same instant can both pass.
 */
export function discoveryConflict(holder: ServerDiscovery | null, port: number): ServerDiscovery | null {
    const live = liveOtherServer(holder);
    return live !== null && live.port !== port ? live : null;
}

/** The message of a failed bind: the server of the discovery file when it holds the port, else a different process. */
function describeBindFailure(cause: unknown): string {
    const port = env.serverPort;
    const holder = liveOtherServer(readServerDiscovery().unwrapOr(null));
    if (holder !== null && holder.port === port) {
        return `An Inflexa server already runs on 127.0.0.1:${port} (pid ${holder.pid}). \`inflexa server status\` shows it, and \`inflexa server stop\` stops it.`;
    }
    return (
        `Could not bind 127.0.0.1:${port} (${describeCause(cause)}). The Inflexa server of this build channel always uses this port, ` +
        `thus a different process can hold it. Stop that process, then start the server again.`
    );
}

/**
 * Rotate the server log when it holds `maxBytes` or more: copy it to `<path>.1`, which replaces the old copy,
 * then truncate it. `true` when it rotated.
 *
 * Copy and truncate, not a rename: the detached server writes through the descriptor that it got at its start,
 * and a rename would move that descriptor to the old file. The descriptor is in append mode, thus a write
 * after the truncation goes to the new end of the file. A line that the server writes between the copy and the
 * truncation is lost.
 */
export function rotateServerLog(path: string, maxBytes: number): Result<boolean, FsError> {
    try {
        if (statSync(path).size < maxBytes) return ok(false);
        copyFileSync(path, `${path}.1`);
        truncateSync(path, 0);
        return ok(true);
    } catch (cause) {
        // `statSync` throws a Node errno error. No log file yet is no rotation.
        if (errnoCode(cause) === "ENOENT") return ok(false);
        return err({ type: "io_failed", op: "rotate the server log", cause });
    }
}

/** Measure the log of a detached server each minute, and rotate it at the bound. Gives the stop of the timer. */
function boundServerLog(path: string): () => void {
    // The listener keeps the process alive. The timer must not keep it alive after a stop.
    return runEvery(
        SERVER_LOG_CHECK_MS,
        () => {
            rotateServerLog(path, SERVER_LOG_ROTATE_BYTES).match(
                () => undefined,
                (e) => getLogger("server").warn({ err: e.cause, path }, "could not rotate the server log"),
            );
        },
        { unref: true },
    );
}

/**
 * Spawn the detached child of `inflexa server start`, with its stdout and stderr appended to `logPath`. Its
 * working folder is the home folder, so that a long-lived server holds no folder of the person open. Its environment
 * requests the file pool of the server, which the runtime of the child reads at its first file call. The child runs
 * the stable path of the install: the successor of a restart after `brew upgrade` must run the new keg, not the
 * keg of this process.
 */
export function spawnDetachedServer<C extends Pick<Subprocess, "unref">>(
    logPath: string,
    serveOpts: ServeDetachedOpts<C>,
    predecessor?: Predecessor,
): Result<C, FsError> {
    return mkdirResult(dirname(logPath), "make the server log folder").andThen((): Result<C, FsError> => {
        let fd: number | undefined;
        try {
            fd = openSync(logPath, "a", 0o600);
            writeSync(fd, `\n${SERVER_LOG_HEADER}${pkg.version}, started ${new Date().toISOString()} ---\n`);
            const child = serveOpts.spawn({
                cmd: selfInvocation(
                    [
                        "server",
                        "start",
                        SERVE_DETACHED_CHILD_FLAG,
                        ...(predecessor === undefined ? [] : [SERVE_AFTER_PID_FLAG, String(predecessor.pid)]),
                        ...(predecessor === undefined || predecessor.start === null ? [] : [SERVE_AFTER_START_FLAG, predecessor.start]),
                    ],
                    stableExecutable(),
                ),
                cwd: homedir(),
                env: serverChildEnv(undefined),
                detached: true,
                stdin: "ignore",
                stdout: fd,
                stderr: fd,
            });
            child.unref();
            return ok(child);
        } catch (cause) {
            return err({ type: "io_failed", op: "start the detached server", cause });
        } finally {
            // The child holds its own copy of the descriptor.
            if (fd !== undefined) closeSync(fd);
        }
    });
}

function printBootOutcome(state: ServerBootState): void {
    switch (state.phase) {
        case "ready":
            console.log(`  The harness runtime is ready (${state.connection.provider} · ${state.connection.mode} · ${state.connection.model}).`);
            return;
        case "failed":
            console.error(`  The harness runtime failed to boot: ${state.bootError.message}`);
            for (const line of state.bootError.detailLines) console.error(`    ${line}`);
            return;
        case "setup_required":
            console.log(`  The server needs setup before it boots its runtime. Missing: ${state.missing.join(", ")}.`);
            return;
        case "starting":
            return;
        default: {
            const exhaustive: never = state;
            throw new Error(`unhandled server state: ${JSON.stringify(exhaustive)}`);
        }
    }
}
