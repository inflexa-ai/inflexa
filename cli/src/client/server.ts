import { err, ok, Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import pkg from "../../package.json";
import {
    API_VERSION,
    SHUTDOWN_DRAIN_LIMIT_MS,
    type BinaryInstall,
    type ServerActivity,
    type ServerDiscovery,
    type ServerState,
    type ShutdownAccepted,
    type ShutdownMode,
} from "../api/server.ts";
import { describeCause } from "../lib/cause.ts";
import { CLIENT_START_FLAG } from "../lib/child_flags.ts";
import { fail } from "../lib/cli.ts";
import { selfInvocation } from "../lib/self_invocation.ts";
import { SIGINT_EXIT_CODE, stopForSignal } from "../lib/shutdown.ts";
import { withinDeadline } from "../lib/timer.ts";
import { env, printable, visibleBootError, visibleText } from "../lib/env.ts";
import { rmResult, type FsError } from "../lib/fs.ts";
import {
    acquireInstanceLock,
    foreignHost,
    instanceLockHolder,
    instanceLockPath,
    isProcessAlive,
    processIdentity,
    releaseInstanceLock,
    SERVER_SPAWN_LOCK_KEY,
    SETUP_RUN_LOCK_KEY,
    type LockOutcome,
    type ProcessIdentity,
} from "../lib/lock.ts";
import { ownInstall } from "../modules/update/channel.ts";
import {
    DEFAULT_CLIENT_OPTS,
    describeClientError,
    proveServer,
    readServerDiscovery,
    request,
    serverBaseUrl,
    unprovenMessage,
    type ClientError,
    type ClientOpts,
} from "./api.ts";

/** The upper bound of one probe of a server. A local listener answers in milliseconds. */
const PROBE_TIMEOUT_MS = 2_000;

/** The upper bound of a request to a server that answered its probe, for a read that can touch Postgres. */
const REQUEST_TIMEOUT_MS = 10_000;

/** How long a client waits for a server that it started, from the spawn to the first answer. */
export const SERVER_START_WAIT_MS = 30_000;

/**
 * How long `inflexa server stop` waits for the exit of the process. A `drain` stop first waits for the chat
 * turns, thus it adds the drain limit of the server. The rest covers the shutdown of the runtime.
 */
export const SERVER_STOP_WAIT_MS: Record<ShutdownMode, number> = { now: 60_000, drain: SHUTDOWN_DRAIN_LIMIT_MS + 60_000 };

/**
 * `GET /api/v1/server`: the boot phase of the server, its boot error, and its model connection. A read that `signal`
 * ends gives `aborted`.
 */
export function fetchServerState(opts: ClientOpts = DEFAULT_CLIENT_OPTS, signal?: AbortSignal): ResultAsync<ServerState, ClientError> {
    return request<ServerState>("GET", "/api/v1/server", signal === undefined ? {} : { signal }, opts).map(visibleState);
}

/** `POST /api/v1/server/boot`: boot again after a failed boot. The server answers 202 with its state at once. */
export function requestServerBoot(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ServerState, ClientError> {
    return request<ServerState>("POST", "/api/v1/server/boot", {}, opts).map(visibleState);
}

/**
 * `state` with each text that a message prints made visible: the answer comes from a different process, a boot error
 * can quote the body of an endpoint answer, and the version and the connection come through the config of the server.
 * A phase that a newer server adds keeps its fields as they are.
 */
function visibleState(state: ServerState): ServerState {
    const version = visibleText(state.version);
    if (state.phase === "ready") {
        const { provider, model } = state.connection;
        return { ...state, version, connection: { ...state.connection, provider: visibleText(provider), model: visibleText(model) } };
    }
    if (state.phase === "failed") return { ...state, version, bootError: visibleBootError(state.bootError) };
    return { ...state, version };
}

/** What the discovery file of this channel says about a server right now. */
export type ServerLookup =
    /** No usable discovery file. */
    | { readonly kind: "none" }
    /** The file names a process that is gone: a server that a crash or a kill ended. */
    | { readonly kind: "stale"; readonly discovery: ServerDiscovery }
    /**
     * The process of the file lives, but its port did not answer within the probe limit. `probe` is `aborted` when the
     * port took the probe and the limit ended it, and `unreachable` when no listener took it.
     */
    | { readonly kind: "silent"; readonly discovery: ServerDiscovery; readonly probe: "aborted" | "unreachable" }
    | { readonly kind: "answering"; readonly discovery: ServerDiscovery; readonly state: ServerState };

/** A server that answered: its discovery file, and the state that it sent. */
export type ConnectedServer = { readonly discovery: ServerDiscovery; readonly state: ServerState };

/** Why a command has no server that it can use. */
export type ServerError =
    | { readonly type: "discovery_unreadable"; readonly path: string; readonly cause: unknown }
    /** A listener on the port of the file answered the probe with an error, for example a token that does not match. */
    | { readonly type: "refused"; readonly discovery: ServerDiscovery; readonly error: ClientError }
    /** The port of the file answers, and the listener did not prove that it is the server of the file. It got no token. */
    | { readonly type: "unproven"; readonly discovery: ServerDiscovery }
    /** No server answers, and this client does not start one (`INFLEXA_SERVER_FILE` names the server). */
    | { readonly type: "not_running"; readonly path: string }
    /** The discovery file names a server on a different host, which shares this data folder. */
    | { readonly type: "other_host"; readonly path: string; readonly discovery: ServerDiscovery; readonly host: string }
    /** The server speaks a different version of the HTTP API. */
    | { readonly type: "api_mismatch"; readonly discovery: ServerDiscovery; readonly state: ServerState }
    /** The process of the file lives, but its port gave no answer within the start limit: a busy or a hung server. */
    | { readonly type: "not_answering"; readonly discovery: ServerDiscovery; readonly waitedMs: number; readonly logPath: string }
    | { readonly type: "start_failed"; readonly detail: string; readonly logPath: string }
    | { readonly type: "start_timeout"; readonly waitedMs: number; readonly logPath: string };

/** How a client reads the discovery file and probes the server that it names. Tests replace each one. */
export type ServerLookupOpts = {
    readonly discoveryPath: string;
    readonly readDiscovery: (path: string) => Result<ServerDiscovery | null, FsError>;
    readonly isProcessAlive: (process: ProcessIdentity) => boolean;
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
    readonly probeTimeoutMs: number;
};

/** The production {@link ServerLookupOpts}: the discovery file of this channel, and a probe of 2 s. */
export const DEFAULT_SERVER_LOOKUP_OPTS: ServerLookupOpts = {
    discoveryPath: env.serverFilePath,
    readDiscovery: readServerDiscovery,
    isProcessAlive,
    fetch: (url, init) => fetch(url, init),
    probeTimeoutMs: PROBE_TIMEOUT_MS,
};

/** The client options of the server that `discovery` names, with an upper bound on each request. */
export function serverClient(discovery: ServerDiscovery, fetchFn: ServerLookupOpts["fetch"], timeoutMs: number): ClientOpts {
    const endpoint = { baseUrl: serverBaseUrl(discovery.port), token: discovery.token };
    const bounded: ClientOpts["fetch"] = (url, init) => fetchFn(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
    return { discover: (signal) => proveServer(endpoint, bounded, signal), fetch: bounded };
}

/** The process that a discovery file names, for the same liveness rule as a lock file. */
export function discoveryProcess(discovery: ServerDiscovery): ProcessIdentity {
    return { pid: discovery.pid, machine: discovery.machine, host: discovery.host, start: discovery.processStart };
}

/**
 * Read the discovery file, and probe the server that it names with `GET /api/v1/server`. On this machine, a dead or a
 * reused pid is a stale file, and its port gets no request: a different program can hold it. A listener that proves
 * itself is a server of this machine, whatever machine id the file names. With no proof, a file of a different machine
 * names the server of that host. This writes nothing, thus a read-only command can call it.
 */
export async function lookupServer(opts: ServerLookupOpts = DEFAULT_SERVER_LOOKUP_OPTS): Promise<Result<ServerLookup, ServerError>> {
    const read = opts.readDiscovery(opts.discoveryPath);
    if (read.isErr()) return err({ type: "discovery_unreadable", path: opts.discoveryPath, cause: read.error.cause });
    const discovery = read.value;
    if (discovery === null) return ok({ kind: "none" });
    // A file of a different host counts as alive here.
    if (!opts.isProcessAlive(discoveryProcess(discovery))) return ok({ kind: "stale", discovery });
    // The probe limit is the signal of the request, thus a port that takes the probe and does not answer gives `aborted`.
    const probe = await fetchServerState(serverClient(discovery, opts.fetch, opts.probeTimeoutMs), AbortSignal.timeout(opts.probeTimeoutMs));
    if (probe.isOk()) return ok({ kind: "answering", discovery, state: probe.value });
    // A server of a different host listens on the loopback address of that host, thus no answer here says
    // nothing of it. It holds the runtime lock of the shared data folder, and a server here could not boot.
    const host = foreignHost(discoveryProcess(discovery));
    if (host !== null) return err({ type: "other_host", path: opts.discoveryPath, discovery, host });
    switch (probe.error.type) {
        case "unproven":
            return err({ type: "unproven", discovery });
        case "http":
        case "bad_json":
            return err({ type: "refused", discovery, error: probe.error });
        case "unreachable":
        case "aborted":
            // The process can end during the probe.
            return ok(opts.isProcessAlive(discoveryProcess(discovery)) ? { kind: "silent", discovery, probe: probe.error.type } : { kind: "stale", discovery });
        default: {
            const exhaustive: never = probe.error;
            throw new Error(`unhandled client error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Remove the discovery file at `path` when it still names `pid`. The file is read again first: a server that
 * started since the lookup wrote a new file, and that file must stay.
 */
export function removeStaleDiscovery(path: string, pid: number): void {
    if (readServerDiscovery(path).unwrapOr(null)?.pid !== pid) return;
    // A stale file that stays does no harm: the next server replaces it with a rename.
    rmResult(path, "remove a stale server discovery file").match(
        () => undefined,
        () => undefined,
    );
}

/** What {@link waitForServer} reads and how long it waits. Tests replace each one. */
export type ServerWaitOpts = ServerLookupOpts & {
    readonly removeStale: (path: string, pid: number) => void;
    readonly sleep: (ms: number) => Promise<void>;
    readonly now: () => number;
    readonly pollMs: number;
    readonly startWaitMs: number;
    /** The log of a background server, which a start error names. */
    readonly logPath: string;
};

/** What {@link stopServer} sends and how long it waits for the exit. Tests replace each one. */
export type ServerStopOpts = ServerLookupOpts & {
    readonly sleep: (ms: number) => Promise<void>;
    readonly now: () => number;
    /** The interval of the liveness read of the process while a stop waits for the exit. */
    readonly exitPollMs: number;
    readonly stopWaitMs: Record<ShutdownMode, number>;
    /** Ask the process of the file to stop with a signal. False when the process is not proven, or does not take it. */
    readonly signalStop: (discovery: ServerDiscovery) => boolean;
    readonly logPath: string;
};

/** What {@link ensureServer} reads, locks, and starts. Tests replace each one. */
export type EnsureServerOpts = ServerWaitOpts &
    ServerStopOpts & {
        /** False when a different owner starts and stops the server, for example a test. */
        readonly autoStart: boolean;
        readonly acquireSpawnLock: () => LockOutcome;
        readonly releaseSpawnLock: () => void;
        /** Run `inflexa server start`, and settle at its exit. The error channel holds why it failed. */
        readonly startServer: () => Promise<Result<void, string>>;
        /** Tells the person why the command waits. */
        readonly notice: (line: string) => void;
    };

/** The production {@link EnsureServerOpts}. */
export const DEFAULT_ENSURE_SERVER_OPTS: EnsureServerOpts = {
    ...DEFAULT_SERVER_LOOKUP_OPTS,
    removeStale: removeStaleDiscovery,
    sleep: (ms) => Promise.sleep(ms),
    now: () => Date.now(),
    pollMs: 200,
    startWaitMs: SERVER_START_WAIT_MS,
    exitPollMs: 250,
    stopWaitMs: SERVER_STOP_WAIT_MS,
    signalStop: signalServer,
    logPath: env.serverLogPath,
    autoStart: env.serverAutoStart,
    acquireSpawnLock: () => acquireInstanceLock(SERVER_SPAWN_LOCK_KEY),
    releaseSpawnLock: () => releaseInstanceLock(SERVER_SPAWN_LOCK_KEY),
    startServer: startDetachedServer,
    notice: (line) => console.error(line),
};

/**
 * Connect to the local server, or start one: the check of each `instance` command before its action runs.
 *
 * A server that answers in any phase counts, because the SQLite routes work before the runtime is ready. A
 * server whose process lives but whose port does not answer is busy: the client waits for it up to the start
 * limit, and it never starts a second server, which could not bind the port. With no server, the client
 * removes a stale discovery file, takes the `server-spawn` lock, reads the file again, and runs
 * `inflexa server start`. A client that finds the lock held starts nothing, and waits for the answer of the
 * server that the holder starts.
 *
 * A server of an older version than this client is replaced when it has no active work: an update leaves the
 * old server running with its old code. With active work it stays, and the client warns. A server with a
 * different `apiVersion` that stays is refused: its routes can send bodies that this client does not know.
 */
export async function ensureServer(opts: EnsureServerOpts = DEFAULT_ENSURE_SERVER_OPTS): Promise<Result<ConnectedServer, ServerError>> {
    return connectOrStart(opts, true);
}

async function connectOrStart(opts: EnsureServerOpts, mayReplace: boolean): Promise<Result<ConnectedServer, ServerError>> {
    const found = await findServer(opts);
    if (found.isErr()) return err(found.error);
    if (found.value !== null) return useServer(found.value, opts, mayReplace);
    if (!opts.autoStart) return err({ type: "not_running", path: opts.discoveryPath });

    const lock = opts.acquireSpawnLock();
    if (!lock.acquired) return (await waitForServer(opts, () => null)).andThen(sameApiVersion);
    let raced: ConnectedServer;
    try {
        const again = await findServer(opts);
        if (again.isErr()) return err(again.error);
        if (again.value === null) {
            opts.notice(`Starting the Inflexa server in the background. Its log: ${opts.logPath}`);
            const started = await opts.startServer();
            if (started.isErr()) return err({ type: "start_failed", detail: started.error, logPath: opts.logPath });
            return (await waitForServer(opts, () => null)).andThen(sameApiVersion);
        }
        raced = again.value;
    } finally {
        opts.releaseSpawnLock();
    }
    // A different client started this server between the two reads. A replace takes the lock again.
    return useServer(raced, opts, mayReplace);
}

/**
 * The server that answers, or `null` when none runs. A stale discovery file is removed on the way. A server
 * whose process lives but whose port is silent gets the start limit to answer: a long synchronous step of the
 * server, for example a large scan, holds its event loop, and a second server would only fail at the bind.
 *
 * The wait needs the start token of the file. With no token, a live pid can be a different process that took
 * the pid of a server that is gone, thus the client goes to the start, and a second server fails at the bind.
 */
async function findServer(opts: EnsureServerOpts): Promise<Result<ConnectedServer | null, ServerError>> {
    const start = opts.now();
    let told = false;
    for (;;) {
        const found = await lookupServer(opts);
        if (found.isErr()) return err(found.error);
        const lookup = found.value;
        switch (lookup.kind) {
            case "answering":
                return ok({ discovery: lookup.discovery, state: lookup.state });
            case "stale":
                opts.removeStale(opts.discoveryPath, lookup.discovery.pid);
                return ok(null);
            case "none":
                return ok(null);
            case "silent": {
                if (lookup.discovery.processStart === null) return ok(null);
                const waitedMs = opts.now() - start;
                if (waitedMs >= opts.startWaitMs) return err({ type: "not_answering", discovery: lookup.discovery, waitedMs, logPath: opts.logPath });
                if (!told) {
                    opts.notice(
                        `The Inflexa server (pid ${lookup.discovery.pid}) runs but does not answer. It can be busy. Waiting up to ${Math.round(opts.startWaitMs / 1000)} s for it.`,
                    );
                    told = true;
                }
                await opts.sleep(opts.pollMs);
                break;
            }
            default: {
                const exhaustive: never = lookup;
                throw new Error(`unhandled server lookup: ${JSON.stringify(exhaustive)}`);
            }
        }
    }
}

/** Whether `server` runs an older inflexa than this client, for example the server from before an update. */
function isOlderServer(server: ConnectedServer): boolean {
    return Bun.semver.order(server.state.version, pkg.version) < 0;
}

/**
 * Use the server that answers. An older server with no active work is stopped, and the client starts the
 * server of its own version. An older server with active work stays, with a warning: a stop would end a chat
 * turn of a different client.
 *
 * Only an older server is replaced. A newer server is the server of a newer install, and a stop by an older
 * client would start the old code again.
 */
async function useServer(server: ConnectedServer, opts: EnsureServerOpts, mayReplace: boolean): Promise<Result<ConnectedServer, ServerError>> {
    if (!mayReplace || !opts.autoStart || !isOlderServer(server)) return sameApiVersion(server);
    const versions = `The Inflexa server (pid ${server.discovery.pid}) is inflexa ${server.state.version}, and this command is inflexa ${pkg.version}.`;
    const activity = await fetchServerActivity(server.discovery, opts.fetch);
    if (activity.isErr() || hasActiveWork(activity.value)) {
        const paused = activity.isOk() ? await onlyPausedRuns(server.discovery, activity.value, opts.fetch) : [];
        const work = activity.isOk() ? describeActivity(activity.value) : "unknown, because the activity read failed";
        opts.notice(
            paused.length === 0
                ? `${versions} It has active work (${work}), thus it keeps running. Run \`inflexa server stop\` when the work ends.`
                : `${versions} ${describePausedRuns(paused)}`,
        );
        return sameApiVersion(server);
    }
    opts.notice(`${versions} It has no active work, thus it stops, and inflexa ${pkg.version} starts.`);
    const stopped = await stopServer(server.discovery, "drain", opts, opts.notice);
    if (stopped.isErr()) return err({ type: "start_failed", detail: stopped.error, logPath: opts.logPath });
    return connectOrStart(opts, false);
}

// An older server can answer in another form, thus these schemas read its answers. Each literal is a condition: work
// that is no paused run, or that does not fit, gives no match.
const runWaiterSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("step"), stepId: z.string() }),
    z.object({ kind: z.literal("synthesis") }),
    z.object({ kind: z.literal("run") }),
]);
const pausedRunsSchema = z.object({
    hasMore: z.literal(false),
    pausedWork: z.array(
        z.object({
            workId: z.uuid(),
            kind: z.literal("run"),
            analysisId: z.uuid(),
            waiting: z.array(z.object({ state: z.literal("paused"), waiter: runWaiterSchema })).min(1),
        }),
    ),
});
const liveRunSchema = z.object({
    status: z.literal("running"),
    planTitle: z.string().nullish(),
    steps: z.array(z.object({ stepId: z.string(), status: z.string() })),
});

/**
 * The names of the paused runs of the server, when they are all its work, else none. A paused run ends only by an act of
 * a person, thus the advice to wait for its end would hold the old server for ever. A read that fails, and a run with
 * another step that works, give none.
 */
async function onlyPausedRuns(discovery: ServerDiscovery, activity: ServerActivity, fetchFn: ServerLookupOpts["fetch"]): Promise<string[]> {
    if (activity.turns > 0 || activity.durable.state !== "counted") return [];
    const client = serverClient(discovery, fetchFn, REQUEST_TIMEOUT_MS);
    // One limit for all the reads: the command of the person waits for them.
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const read = async <T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> =>
        (await request<unknown>("GET", path, { signal }, client)).match(
            (body) => schema.safeParse(body).data,
            () => undefined,
        );
    const paused = (await read("/api/v1/paused-work", pausedRunsSchema))?.pausedWork ?? [];
    if (new Set(paused.map(({ workId }) => workId)).size !== activity.durable.runs) return [];
    const names: string[] = [];
    for (const { workId, analysisId, waiting } of paused) {
        const run = await read(`/api/v1/analyses/${analysisId}/run/${workId}`, liveRunSchema);
        const held = new Set(waiting.map(({ waiter }) => (waiter.kind === "step" ? waiter.stepId : waiter.kind)));
        if (run === undefined || run.steps.some(({ stepId, status }) => status === "running" && !held.has(stepId))) return [];
        names.push(run.planTitle == null ? `run ${workId}` : `"${visibleText(run.planTitle)}" (run ${workId})`);
    }
    return names;
}

function describePausedRuns(names: readonly string[]): string {
    const [only, it] = names.length === 1 ? ["a paused run holds", "the run"] : ["paused runs hold", "each run"];
    return (
        `Only ${only} it: ${names.join(", ")}. You have two ways. Resume ${it} in the Inflexa window that is still open, and wait for its end. ` +
        "Or run `inflexa server stop`: the new version cancels a run that it cannot continue, and a retry keeps each complete step."
    );
}

/** Send the stop request to the server of `discovery`, and wait for the exit of its process. `say` tells the person. */
export async function stopServer(
    discovery: ServerDiscovery,
    mode: ShutdownMode,
    opts: ServerStopOpts,
    say: (line: string) => void,
): Promise<Result<void, string>> {
    const sent = await requestServerShutdown(discovery, mode, opts.fetch);
    // The exit of a stop can close the connection before the 202 arrives. Thus only an answer with an error ends
    // the stop here, and a broken connection still waits for the exit.
    if (sent.isErr() && sent.error.type !== "unreachable") return err(`The Inflexa server refused the stop: ${describeClientError(sent.error)}`);
    const turns = sent.isOk() ? sent.value.activeTurns : 0;
    const waitTurns =
        sent.isOk() && sent.value.mode === "drain" && turns > 0
            ? ` It waits up to ${SHUTDOWN_DRAIN_LIMIT_MS / 1000} s for ${turns} running chat turn${turns === 1 ? "" : "s"}.`
            : "";
    say(`Stopping the Inflexa server (pid ${discovery.pid}).${waitTurns}`);
    return waitForExit(discovery, opts.stopWaitMs[mode], opts);
}

/**
 * Stop a server that cannot prove itself, for example one of an older version: with a signal to the process of the
 * discovery file, thus the listener on the port gets nothing. The signal starts the same stop as the mode `now`.
 */
export async function stopUnprovenServer(discovery: ServerDiscovery, opts: ServerStopOpts, say: (line: string) => void): Promise<Result<void, string>> {
    if (!opts.signalStop(discovery)) {
        return err(
            `The program at ${serverBaseUrl(discovery.port)} did not prove that it is your Inflexa server, thus it got no stop request. ` +
                `If process ${discovery.pid} is an Inflexa server, end it. If not, remove ${printable(opts.discoveryPath)}.`,
        );
    }
    say(`Stopping the Inflexa server (pid ${discovery.pid}) with a signal, because it cannot prove itself on its port.`);
    return waitForExit(discovery, opts.stopWaitMs.now, opts);
}

/** Send SIGTERM to the process of `discovery`, when its start time proves that it is the process that wrote the file. */
export function signalServer(discovery: ServerDiscovery): boolean {
    const own = discoveryProcess(discovery);
    if (own.start === null || foreignHost(own) !== null || processIdentity(own.pid).start !== own.start) return false;
    return Result.fromThrowable(
        () => process.kill(own.pid, "SIGTERM"),
        () => false,
    )().unwrapOr(false);
}

async function waitForExit(discovery: ServerDiscovery, waitMs: number, opts: ServerStopOpts): Promise<Result<void, string>> {
    const start = opts.now();
    while (opts.isProcessAlive(discoveryProcess(discovery))) {
        if (opts.now() - start >= waitMs) {
            return err(`The Inflexa server (pid ${discovery.pid}) still runs ${Math.round(waitMs / 1000)} s after the stop request. Its log: ${opts.logPath}`);
        }
        await opts.sleep(opts.exitPollMs);
    }
    return ok(undefined);
}

/**
 * Probe until a server answers, up to the start limit. `gaveUp` ends the wait early with its reason, for
 * example the exit of the process that was to answer.
 */
export async function waitForServer(opts: ServerWaitOpts, gaveUp: () => string | null): Promise<Result<ConnectedServer, ServerError>> {
    const start = opts.now();
    for (;;) {
        const found = await findAnsweringServer(opts);
        if (found.isErr()) return err(found.error);
        if (found.value !== null) return ok(found.value);
        const reason = gaveUp();
        if (reason !== null) return err({ type: "start_failed", detail: reason, logPath: opts.logPath });
        const waitedMs = opts.now() - start;
        if (waitedMs >= opts.startWaitMs) return err({ type: "start_timeout", waitedMs, logPath: opts.logPath });
        await opts.sleep(opts.pollMs);
    }
}

/** The server that answers, or `null`. A stale discovery file is removed on the way. */
async function findAnsweringServer(opts: ServerWaitOpts): Promise<Result<ConnectedServer | null, ServerError>> {
    const found = await lookupServer(opts);
    if (found.isErr()) return err(found.error);
    const lookup = found.value;
    switch (lookup.kind) {
        case "answering":
            return ok({ discovery: lookup.discovery, state: lookup.state });
        case "stale":
            opts.removeStale(opts.discoveryPath, lookup.discovery.pid);
            return ok(null);
        case "none":
        case "silent":
            return ok(null);
        default: {
            const exhaustive: never = lookup;
            throw new Error(`unhandled server lookup: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function sameApiVersion(server: ConnectedServer): Result<ConnectedServer, ServerError> {
    return server.state.apiVersion === API_VERSION ? ok(server) : err({ type: "api_mismatch", discovery: server.discovery, state: server.state });
}

/** How long a client waits for the exit of `inflexa server start`: its own start limit, and a margin for its startup. */
const START_COMMAND_WAIT_MS = SERVER_START_WAIT_MS + 15_000;

/**
 * Run `inflexa server start` with the same executable: the compiled binary, or `bun` and the source entry in a
 * dev checkout. Its stdout would mix into the output of the command, thus only its stderr reaches the person:
 * `inherit` prints it in the terminal of a command, and `pipe` puts it into the error, for a TUI that owns the
 * terminal.
 */
export async function startDetachedServer(stderr: "inherit" | "pipe" = "inherit"): Promise<Result<void, string>> {
    const spawned = Result.fromThrowable(
        () => Bun.spawn({ cmd: selfInvocation(["server", "start", CLIENT_START_FLAG]), stdin: "ignore", stdout: "ignore", stderr }),
        (cause) => describeCause(cause),
    )();
    if (spawned.isErr()) return err(`the spawn of \`inflexa server start\` failed (${spawned.error})`);
    const child = spawned.value;
    // A pending timer holds the event loop, thus the deadline must clear when the child exits first.
    const exited = await withinDeadline(child.exited, START_COMMAND_WAIT_MS);
    if (exited.kind === "timeout") return err(`\`inflexa server start\` did not finish within ${START_COMMAND_WAIT_MS / 1000} s`);
    const code = exited.value;
    if (code === 0) return ok(undefined);
    const said =
        child.stderr instanceof ReadableStream ? (await ResultAsync.fromPromise(new Response(child.stderr).text(), () => null)).unwrapOr("").trim() : "";
    return err(`\`inflexa server start\` exited with code ${code}${said === "" ? "" : `: ${said}`}`);
}

/** The path and the install channel of a binary, or the words for a discovery file of an older server that does not say. */
export function describeInstall(install: BinaryInstall | null): string {
    return install === null ? "a path that the server did not record" : `${printable(install.path)} (${install.channel})`;
}

/** One message for a person, for each {@link ServerError}. */
export function describeServerError(e: ServerError): string {
    switch (e.type) {
        case "discovery_unreadable":
            return `Could not read the server discovery file ${printable(e.path)} (${describeCause(e.cause)}).`;
        case "refused":
            return `The Inflexa server at ${serverBaseUrl(e.discovery.port)} (pid ${e.discovery.pid}) refused the request: ${describeClientError(e.error)}`;
        case "unproven":
            return unprovenMessage(serverBaseUrl(e.discovery.port));
        case "not_running":
            return `No Inflexa server runs: ${printable(e.path)} names none. Start the server with \`inflexa server start\`, then try again.`;
        case "other_host":
            return (
                `The Inflexa server of this data folder runs on the host ${e.host} (pid ${e.discovery.pid}), which shares the folder. ` +
                `Stop Inflexa on ${e.host} (\`inflexa server stop\` there). If that host is gone, remove ${printable(e.path)}.`
            );
        case "api_mismatch":
            return (
                `The Inflexa server (pid ${e.discovery.pid}) is inflexa ${e.state.version} with API version ${e.state.apiVersion}, ` +
                `from ${describeInstall(e.discovery.install)}. This command is inflexa ${pkg.version} with API version ${API_VERSION}, ` +
                `from ${describeInstall(ownInstall())}. Run \`inflexa server stop\`, then try again.`
            );
        case "not_answering":
            return (
                `The Inflexa server (pid ${e.discovery.pid}, port ${e.discovery.port}) runs but did not answer within ${Math.round(e.waitedMs / 1000)} s. ` +
                `It can be busy: try again later. \`inflexa server status\` shows it, and \`inflexa server stop\` stops it. See its log: ${printable(e.logPath)}`
            );
        case "start_failed":
            return `Could not start the Inflexa server: ${e.detail}. See its log: ${printable(e.logPath)}`;
        case "start_timeout":
            return `The Inflexa server did not answer within ${Math.round(e.waitedMs / 1000)} s of its start. See its log: ${printable(e.logPath)}`;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled server error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Connect to the local server, or start one, then give. Otherwise print why and exit. The check of each
 * `instance` command before its action runs (cli/agent_policy.ts).
 */
export async function requireServer(opts: EnsureServerOpts = DEFAULT_ENSURE_SERVER_OPTS): Promise<void> {
    (await ensureServer(opts)).match(
        () => undefined,
        (e) => fail(describeServerError(e)),
    );
}

/** `GET /api/v1/server/activity`: the work that a stop of the server interrupts. */
export function fetchServerActivity(
    discovery: ServerDiscovery,
    fetchFn: ServerLookupOpts["fetch"] = DEFAULT_SERVER_LOOKUP_OPTS.fetch,
): ResultAsync<ServerActivity, ClientError> {
    return request<ServerActivity>("GET", "/api/v1/server/activity", {}, serverClient(discovery, fetchFn, REQUEST_TIMEOUT_MS));
}

/** `POST /api/v1/server/shutdown`: start the stop of the server. The server answers 202 at once. */
export function requestServerShutdown(
    discovery: ServerDiscovery,
    mode: ShutdownMode,
    fetchFn: ServerLookupOpts["fetch"] = DEFAULT_SERVER_LOOKUP_OPTS.fetch,
): ResultAsync<ShutdownAccepted, ClientError> {
    return request<ShutdownAccepted>("POST", "/api/v1/server/shutdown", { body: { mode } }, serverClient(discovery, fetchFn, REQUEST_TIMEOUT_MS));
}

/** True when `activity` holds work that a stop interrupts. A ledger that cannot be read counts as work. */
export function hasActiveWork(activity: ServerActivity): boolean {
    const durable = activity.durable;
    const durableWork = durable.state === "unreadable" || (durable.state === "counted" && durable.runs > 0);
    return activity.turns > 0 || durableWork;
}

/** The work of `activity` for a person, for example `1 chat turn, 2 runs`, or `none`. */
export function describeActivity(activity: ServerActivity): string {
    const count = (n: number, one: string, many: string): string | null => (n === 0 ? null : `${n} ${n === 1 ? one : many}`);
    const durable = activity.durable;
    const parts = [
        count(activity.turns, "chat turn", "chat turns"),
        durable.state === "counted" ? count(durable.runs, "run", "runs") : null,
        durable.state === "unreadable" ? "runs unknown (the ledger read failed)" : null,
    ].filter((part) => part !== null);
    const work = parts.length === 0 ? "none" : parts.join(", ");
    return activity.stopping === null ? work : `${work} (stopping: ${activity.stopping})`;
}

/** The discovery record of a live server, or `null`. A server of an older version cannot prove itself, and it lives too. */
async function liveServer(opts: ServerLookupOpts): Promise<Result<ServerDiscovery | null, ServerError>> {
    const found = await lookupServer(opts);
    if (found.isErr()) {
        const e = found.error;
        return e.type === "refused" || e.type === "unproven" ? ok(e.discovery) : err(e);
    }
    const lookup = found.value;
    return ok(lookup.kind === "answering" || lookup.kind === "silent" ? lookup.discovery : null);
}

/**
 * Why `command` must not run, or `null`: a live server holds a port other than `ownPort`, the server port of this
 * build. In a production build the server port fixes each port of the stack, thus that server is of a version with
 * other stack ports, for example a version before the move of the production ports. The compose up of `command` would
 * move the containers that its pool and its proxy URL name. A discovery file that cannot be read, or that names a
 * server of a different host, is a problem too, because the owner of the stack is then not known.
 *
 * `ownPort` is `null` in a dev build, where the variables move the server port and the stack ports apart, thus the
 * server port proves nothing. It is `null` under `INFLEXA_SERVER_FILE` too, because that file names a server of a
 * different owner on any port. A `null` port reads no file.
 */
export async function serverOnOtherPortProblem(
    command: string,
    opts: ServerLookupOpts = DEFAULT_SERVER_LOOKUP_OPTS,
    ownPort: number | null = env.isDevelopment || !env.serverAutoStart ? null : env.serverPort,
): Promise<string | null> {
    if (ownPort === null) return null;
    const live = await liveServer(opts);
    if (live.isErr()) return describeServerError(live.error);
    if (live.value === null || live.value.port === ownPort) return null;
    return (
        `An Inflexa server runs on port ${live.value.port} (pid ${live.value.pid}), and this inflexa uses port ${ownPort}. ` +
        `\`${command}\` would move the containers that server uses. Stop it with \`inflexa server stop\`, then run \`${command}\` again.`
    );
}

/** Stop `command` with the {@link serverOnOtherPortProblem} of this build, when it has one. */
export async function refuseServerOnOtherPort(command: string): Promise<void> {
    const problem = await serverOnOtherPortProblem(command);
    if (problem !== null) fail(problem);
}

/**
 * Take the marker of a setup run for `command`, then read the phase of a live server. Gives the release of the marker,
 * or the refusal.
 *
 * The marker is on disk before the read, and the setup gate of the server reads it before its first await (SetupService
 * `missing`). Thus a boot that the read does not see waits for the end of the run. The run refuses each state in which a
 * boot can read the settings now, or in which that is not known: see {@link setupRunRefusal}.
 *
 * Until the release, SIGINT stops the process through the shutdown chain, thus the exit hook of src/index.ts removes the
 * marker. The default SIGINT ends the process with no exit hook, thus the handler comes before the marker and goes
 * after it.
 */
export async function claimSetupRun(command: string, opts: ServerLookupOpts = DEFAULT_SERVER_LOOKUP_OPTS): Promise<Result<() => void, string>> {
    const onInterrupt = (): void => stopForSignal(SIGINT_EXIT_CODE);
    process.on("SIGINT", onInterrupt);
    const held = acquireInstanceLock(SETUP_RUN_LOCK_KEY);
    if (!held.acquired) {
        process.off("SIGINT", onInterrupt);
        return err(`An \`${command}\` run holds the setup (pid ${held.holderPid}). Run \`${command}\` again when it ends.`);
    }
    const release = (): void => {
        releaseInstanceLock(SETUP_RUN_LOCK_KEY);
        process.off("SIGINT", onInterrupt);
    };
    // The acquire passes when the lock file cannot be written. It also keeps a record of this pid with a different start,
    // which the gate reads as a dead run. The release then removes that record.
    const refusal =
        instanceLockHolder(SETUP_RUN_LOCK_KEY) === process.pid
            ? (await lookupServer(opts)).match(
                  (lookup) => setupRunRefusal(command, lookup),
                  (e) => describeServerError(e),
              )
            : `The marker of the setup run, ${printable(instanceLockPath(SETUP_RUN_LOCK_KEY))}, does not hold this run: the write failed, or the file held a process that is gone. ` +
              `Without the marker, a boot of the server can read the settings that \`${command}\` writes. Run \`${command}\` again.`;
    if (refusal === null) return ok(release);
    release();
    return err(refusal);
}

/**
 * Why a setup run must not write now, from the lookup of the server, or `null`. A server in `starting` reads the settings
 * now, and a server that runs a setup step writes them. A server of a different API version reads no marker. A silent
 * server can be in `starting`. A lookup error refuses for the same reason.
 */
function setupRunRefusal(command: string, lookup: ServerLookup): string | null {
    switch (lookup.kind) {
        case "none":
        case "stale":
            return null;
        case "silent":
            // A file with no start token (each file on Windows) names a pid that a different process can hold now, as
            // ensureServer reads it. A port that took the probe still names a live server.
            return lookup.discovery.processStart === null && lookup.probe === "unreachable"
                ? null
                : `An Inflexa server runs (pid ${lookup.discovery.pid}) and does not answer, thus its boot phase is not known. Run \`${command}\` again when it answers.`;
        case "answering": {
            const { state, discovery } = lookup;
            if (state.apiVersion !== API_VERSION) {
                return (
                    `The Inflexa server (pid ${discovery.pid}) speaks API version ${state.apiVersion}, and this inflexa speaks ${API_VERSION}. ` +
                    `That server does not wait for \`${command}\`. Stop it with \`inflexa server stop\`, then run \`${command}\` again.`
                );
            }
            if (state.phase === "starting") {
                return (
                    `An Inflexa server boots now (pid ${discovery.pid}). Its boot reads the settings that \`${command}\` writes. ` +
                    `Run \`${command}\` again when the boot ends.`
                );
            }
            if (state.phase !== "ready" && state.setupBusy) {
                return `The Inflexa server (pid ${discovery.pid}) runs a setup step: an engine selection, a Postgres job, or a start of the proxy. Run \`${command}\` again when the step ends.`;
            }
            return null;
        }
        default: {
            const exhaustive: never = lookup;
            throw new Error(`unhandled server lookup: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Stop `command` with an instruction when a server runs. For a `machine` command that must not run under a
 * live server. With no live discovery file, the port of this channel is probed with no token: a server whose
 * file is gone still holds the Postgres and the runtime.
 */
export async function refuseWhileServerAnswers(command: string, opts: ServerLookupOpts = DEFAULT_SERVER_LOOKUP_OPTS): Promise<void> {
    const live = (await liveServer(opts)).match(
        (server) => server,
        (e) => fail(describeServerError(e)),
    );
    if (live !== null) {
        fail(`An Inflexa server runs (pid ${live.pid}, port ${live.port}). Stop it with \`inflexa server stop\`, then run \`${command}\` again.`);
    }
    const baseUrl = serverBaseUrl(env.serverPort);
    const probe = await ResultAsync.fromPromise(opts.fetch(`${baseUrl}/api/v1/server`, { signal: AbortSignal.timeout(opts.probeTimeoutMs) }), () => null);
    if (probe.isOk()) fail(`A server answers at ${baseUrl}, the port of the Inflexa server. Stop it first, then run \`${command}\` again.`);
}
