import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { err, ok } from "neverthrow";

import { API_VERSION, type BootRequest, type ServerBootState, type ServerDiscovery } from "../api/server.ts";
import { proveServer, type ClientOpts } from "../client/api.ts";
import { env } from "../lib/env.ts";
import { ownProcessIdentity } from "../lib/lock.ts";
import { buildApp, type AppDeps } from "../server/app.ts";
import type { ServerBoot } from "../server/boot.ts";
import { createDataReader, DEFAULT_DATA_READER_OPTS } from "../server/data_reader.ts";
import type { HarnessRuntime } from "../modules/harness/runtime.ts";
import type { ServerLifecycle } from "../server/lifecycle.ts";
import { listen, writeServerDiscovery } from "../server/serve.ts";
import { ownInstall } from "../modules/update/channel.ts";
import { assertTestSandbox } from "./sandbox.ts";
import { freshDb } from "./db.ts";
import { idleSetup } from "./setup.ts";
import { createBrowserSessionStore } from "../server/browser_session.ts";
import { present } from "../lib/present.ts";
import { describeCause } from "../lib/cause.ts";

/** A local server for a test, in this process, on a free port, with its own discovery file. */
export type TestServer = {
    /** `http://127.0.0.1:<port>`. */
    readonly baseUrl: string;
    /** The port that the OS picked. */
    readonly port: number;
    readonly token: string;
    /** The discovery file, in a folder of its own inside the test sandbox. Its pid is the pid of this process. */
    readonly discoveryPath: string;
    /** The env that a spawned `inflexa` child needs to find this server. Pass it to `runCliAsync`. */
    readonly childEnv: Record<string, string>;
    /** The client options of a fetcher that runs in this process. */
    readonly clientOpts: ClientOpts;
    /** Stop the listener and remove the folder of the discovery file. */
    stop(): Promise<void>;
};

/**
 * A boot that never starts: the phase stays `starting`, thus a route behind `requireRuntime` gives 503
 * `unavailable`, and each SQLite route works.
 */
export function idleBoot<R = HarnessRuntime>(): ServerBoot<R> {
    const startedAt = new Date().toISOString();
    return heldBoot<R>({
        version: "0.0.0-test",
        apiVersion: API_VERSION,
        startedAt,
        phase: "starting",
        boot: { attemptStartedAt: startedAt, step: null, done: [] },
    }).boot;
}

/** A boot that holds `state` and records the request of each call of `start`. A test of a route that reads the phase gives the phase it wants. */
export function heldBoot<R = HarnessRuntime>(
    state: ServerBootState,
): { boot: ServerBoot<R>; starts: () => number; requests: () => (BootRequest | undefined)[] } {
    const requests: (BootRequest | undefined)[] = [];
    return {
        boot: {
            state: () => state,
            runtime: () => null,
            start: (request) => {
                requests.push(request);
                return Promise.resolve();
            },
        },
        starts: () => requests.length,
        requests: () => [...requests],
    };
}

/**
 * The {@link AppDeps} of an app test that does not exercise the boot, the stop, or the setup: an idle boot, an idle
 * lifecycle, a gate that passes, and new stores. `over` replaces the parts that a test steers.
 */
export function idleAppDeps(token: string, over: Partial<AppDeps> = {}): AppDeps {
    return {
        token,
        lifecycle: idleLifecycle(),
        boot: idleBoot(),
        setup: idleSetup(),
        sessions: createBrowserSessionStore(),
        reader: createDataReader({
            ...DEFAULT_DATA_READER_OPTS,
            start: () => Promise.resolve(err({ reason: "no_engine", message: "A test starts no container." })),
            remove: () => Promise.resolve(),
        }),
        ...over,
    };
}

/**
 * A lifecycle that never stops the process: the test process must outlive each request. It accepts a stop
 * request and a restart request, and records nothing. A test of the stop builds its own lifecycle
 * (server/test/lifecycle.test.ts).
 */
export function idleLifecycle(): ServerLifecycle {
    return {
        requestShutdown: (mode) => ({ mode, activeTurns: 0 }),
        requestRestart: (mode) => ok({ mode, activeTurns: 0 }),
        stopping: () => null,
        stopForSignal: () => undefined,
        stoppedBySignal: () => false,
        restarting: () => false,
    };
}

/**
 * Start the HTTP app of the server in this process, for an e2e test of an `instance` command. It binds port
 * 0, so the OS picks a free port, and it writes a new discovery file to a new folder inside the test sandbox.
 * Thus two helpers, in one test process or in two, never share a port or a discovery file. It never touches
 * the dev port 8436 or the dev discovery file. A child that runs with `childEnv` connects to it, and never
 * starts a server of its own (`env.serverAutoStart`).
 *
 * The routes read and write the sandboxed SQLite database of this process. Seed and assert through `db/` in
 * the test as before, and do not close the database before the child runs: the child does not open it.
 *
 * Run the child with `runCliAsync` (test_support/cli.ts), never with `runCli`: the sync spawn blocks the
 * event loop that must answer the child. `boot` replaces the idle boot, for a test of a route that needs
 * the runtime.
 */
export function startTestServer(opts: { boot?: ServerBoot } = {}): TestServer {
    const dataDir = dirname(env.dbPath);
    assertTestSandbox(dataDir);
    mkdirSync(dataDir, { recursive: true });
    const discoveryDir = mkdtempSync(join(dataDir, "test-server-"));
    const discoveryPath = join(discoveryDir, "server.json");
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    const boot = opts.boot ?? idleBoot();

    // Test support fails loudly: a test with no server has nothing to run against.
    const server = listen(buildApp(idleAppDeps(token, { boot })), 0).match(
        (s) => s,
        (e) => {
            throw new Error(`startTestServer: could not bind a free port: ${describeCause(e.cause)}`);
        },
    );
    // A TCP listener always has a port; `undefined` is the unix-socket form, which `listen` never makes.
    const port = present(server.port);
    const state = boot.state();
    const discovery: ServerDiscovery = {
        pid: process.pid,
        port,
        token,
        version: state.version,
        apiVersion: state.apiVersion,
        startedAt: state.startedAt,
        channel: "development",
        machine: ownProcessIdentity().machine,
        host: ownProcessIdentity().host,
        processStart: ownProcessIdentity().start,
        install: ownInstall(),
    };
    writeServerDiscovery(discoveryPath, discovery).match(
        () => undefined,
        (e) => {
            void server.stop(true);
            throw new Error(`startTestServer: could not write the discovery file ${discoveryPath}: ${describeCause(e.cause)}`);
        },
    );

    const baseUrl = `http://127.0.0.1:${port}`;
    return {
        baseUrl,
        port,
        token,
        discoveryPath,
        childEnv: { INFLEXA_SERVER_FILE: discoveryPath },
        clientOpts: { discover: (signal) => proveServer({ baseUrl, token }, fetch, signal), fetch: (url, init) => fetch(url, init) },
        stop: async () => {
            await server.stop(true);
            rmSync(discoveryDir, { recursive: true, force: true });
        },
    };
}

/** The per-test scope of the cli e2e command tests: this process's server and its scratch dirs. */
export type CliServerScope = {
    /** The server of the CURRENT test — stopped by the cleanup of the lifecycle below. */
    readonly server: () => TestServer;
    /** A fresh scratch directory, removed by the cleanup of the lifecycle below. */
    readonly tmp: (prefix: string) => string;
};

/**
 * Register the per-test lifecycle the e2e command tests share: a fresh sandboxed database, a server
 * of this process whose `childEnv` a spawned `inflexa` finds, and tracking for the scratch dirs a
 * case creates. The cleanup stops the server and removes every tracked dir — a case that fails midway
 * must not leak either one into the sibling tests of the same process.
 */
export function cliServerScope(): CliServerScope {
    const created: string[] = [];
    let server: TestServer;
    beforeEach(() => {
        freshDb();
        server = startTestServer();
    });
    afterEach(async () => {
        await server.stop();
        for (const dir of created) rmSync(dir, { recursive: true, force: true });
        created.length = 0;
    });
    return {
        server: () => server,
        tmp: (prefix: string) => {
            const dir = mkdtempSync(join(tmpdir(), prefix));
            created.push(dir);
            return dir;
        },
    };
}
