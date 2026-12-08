import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";

import { err, ok, type Result } from "neverthrow";

import pkg from "../../../package.json";
import { API_VERSION, type ServerActivity, type ServerDiscovery, type ServerState } from "../../api/server.ts";
import { env } from "../../lib/env.ts";
import {
    acquireInstanceLock,
    instanceLockPath,
    isProcessAlive,
    machineId,
    processIdentity,
    releaseInstanceLock,
    SERVER_SPAWN_LOCK_KEY,
} from "../../lib/lock.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { runStackChild, srcPath } from "../../test_support/stack_child.ts";
import { describeInstall, describeServerError, ensureServer, lookupServer, type EnsureServerOpts } from "../server.ts";

const DISCOVERY: ServerDiscovery = {
    pid: 7001,
    port: 48001,
    token: "t".repeat(64),
    version: pkg.version,
    apiVersion: API_VERSION,
    startedAt: "2026-10-03T00:00:00.000Z",
    channel: "development",
    machine: null,
    host: null,
    processStart: null,
    install: { path: "/Users/someone/.inflexa/bin/inflexa", channel: "installer" },
};

/** A server whose file carries its start token: a silent port then means a busy server, not a reused pid. */
const BUSY_DISCOVERY: ServerDiscovery = { ...DISCOVERY, processStart: "the start of the server" };

const IDLE: ServerActivity = { stopping: null, turns: 0, profileDrives: 0, durable: { state: "counted", runs: 0, profiles: 0 } };
const BUSY: ServerActivity = { stopping: null, turns: 1, profileDrives: 0, durable: { state: "counted", runs: 0, profiles: 0 } };

const STARTING: ServerState = {
    version: pkg.version,
    apiVersion: API_VERSION,
    startedAt: DISCOVERY.startedAt,
    phase: "starting",
    boot: { attemptStartedAt: DISCOVERY.startedAt, step: null, done: [] },
    stopping: null,
};
const FAILED: ServerState = {
    version: pkg.version,
    apiVersion: API_VERSION,
    startedAt: DISCOVERY.startedAt,
    phase: "failed",
    bootError: { reason: "x", message: "y", detailLines: [] },
    attemptStartedAt: DISCOVERY.startedAt,
    failedAt: DISCOVERY.startedAt,
    failedStep: null,
    stopping: null,
};

type MachineWorld = {
    file: ServerDiscovery | null;
    activity: ServerActivity;
    stops: number[];
    listening: Map<number, { state: ServerState; status?: number }>;
    live: Set<number>;
    lockHeldBy: number | null;
    starts: number;
    removed: number[];
    notices: string[];
    lockTaken: number;
    lockReleased: number;
    onStart: () => Result<void, string>;
    onSleep: (sleeps: number) => void;
};

/**
 * A machine in memory: one discovery file, the listeners by port, the live pids, the spawn lock, and a clock
 * that each sleep advances. `startServer` runs `onStart`, which the test sets to make a server appear or fail.
 */
function machine(): { opts: EnsureServerOpts; world: MachineWorld } {
    const world: MachineWorld = {
        file: null,
        activity: IDLE,
        stops: [],
        listening: new Map<number, { state: ServerState; status?: number }>(),
        live: new Set<number>(),
        lockHeldBy: null,
        starts: 0,
        removed: [],
        notices: [],
        lockTaken: 0,
        lockReleased: 0,
        onStart: (): Result<void, string> => ok(undefined),
        onSleep: (_sleeps: number): void => undefined,
    };
    let clock = 0;
    let sleeps = 0;
    const opts: EnsureServerOpts = {
        discoveryPath: "/test/server.dev.json",
        readDiscovery: () => ok(world.file),
        isProcessAlive: (process) => world.live.has(process.pid),
        fetch: (url) => {
            const { port: portText, pathname } = new URL(url);
            const port = Number(portText);
            const listener = world.listening.get(port);
            if (listener === undefined) return Promise.reject(new Error("ECONNREFUSED"));
            if (pathname === "/api/v1/server/activity") return Promise.resolve(Response.json(world.activity));
            if (pathname === "/api/v1/server/shutdown") {
                const pid = world.file?.pid ?? -1;
                world.stops.push(pid);
                world.listening.delete(port);
                world.live.delete(pid);
                world.file = null;
                return Promise.resolve(Response.json({ mode: "drain", activeTurns: 0 }, { status: 202 }));
            }
            const body = listener.status === undefined ? listener.state : { error: "unauthorized", message: "wrong token" };
            return Promise.resolve(Response.json(body, { status: listener.status ?? 200 }));
        },
        probeTimeoutMs: 2_000,
        removeStale: (_path, pid) => {
            world.removed.push(pid);
            if (world.file?.pid === pid) world.file = null;
        },
        sleep: (ms) => {
            clock += ms;
            sleeps += 1;
            world.onSleep(sleeps);
            return Promise.resolve();
        },
        now: () => clock,
        pollMs: 200,
        startWaitMs: 30_000,
        exitPollMs: 250,
        stopWaitMs: { now: 60_000, drain: 120_000 },
        logPath: "/test/logs/server.dev.log",
        autoStart: true,
        acquireSpawnLock: () => {
            world.lockTaken += 1;
            return world.lockHeldBy === null ? { acquired: true } : { acquired: false, holderPid: world.lockHeldBy };
        },
        releaseSpawnLock: () => {
            world.lockReleased += 1;
        },
        startServer: () => {
            world.starts += 1;
            return Promise.resolve(world.onStart());
        },
        notice: (line) => world.notices.push(line),
    };
    return { opts, world };
}

/** A server that runs: its discovery file, its listener, and its live pid. */
function runServer(world: ReturnType<typeof machine>["world"], discovery: ServerDiscovery = DISCOVERY, state: ServerState = STARTING): void {
    world.file = discovery;
    world.listening.set(discovery.port, { state });
    world.live.add(discovery.pid);
}

describe("ensureServer: connect", () => {
    test("a server that answers in any phase is used, and no lock is taken and nothing starts", async () => {
        for (const state of [STARTING, FAILED]) {
            const { opts, world } = machine();
            runServer(world, DISCOVERY, state);
            expect((await ensureServer(opts))._unsafeUnwrap()).toEqual({ discovery: DISCOVERY, state });
            expect([world.lockTaken, world.starts]).toEqual([0, 0]);
        }
    });

    test("a listener that answers with an error is refused, and nothing starts", async () => {
        const { opts, world } = machine();
        runServer(world);
        world.listening.set(DISCOVERY.port, { state: STARTING, status: 401 });
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "refused" });
        expect(describeServerError(e)).toContain("wrong token");
        expect(world.starts).toBe(0);
    });
});

describe("ensureServer: version skew", () => {
    test("a server of a different apiVersion stops the command with both versions, the path and the install channel of each binary, and the stop instruction (scenario: A server of a different API version)", async () => {
        const { opts, world } = machine();
        const install = { path: "/opt/homebrew/Cellar/inflexa/9.9.9/bin/inflexa", channel: "homebrew" } as const;
        runServer(world, { ...DISCOVERY, apiVersion: API_VERSION + 1, install }, { ...STARTING, version: "9.9.9", apiVersion: API_VERSION + 1 });
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(e.type).toBe("api_mismatch");
        // A test process runs from source, thus the client binary is the runtime that runs the test.
        expect(describeServerError(e)).toBe(
            `The Inflexa server (pid ${DISCOVERY.pid}) is inflexa 9.9.9 with API version ${API_VERSION + 1}, from "/opt/homebrew/Cellar/inflexa/9.9.9/bin/inflexa" (homebrew). ` +
                `This command is inflexa ${pkg.version} with API version ${API_VERSION}, from "${process.execPath}" (source). Run \`inflexa server stop\`, then try again.`,
        );
        expect(world.starts).toBe(0);
    });

    test("a server of a different apiVersion whose discovery file has no install says that the server did not record its path (scenario: A server of a different API version)", async () => {
        const { opts, world } = machine();
        runServer(world, { ...DISCOVERY, apiVersion: API_VERSION + 1, install: null }, { ...STARTING, version: "9.9.9", apiVersion: API_VERSION + 1 });
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(describeServerError(e)).toBe(
            `The Inflexa server (pid ${DISCOVERY.pid}) is inflexa 9.9.9 with API version ${API_VERSION + 1}, from a path that the server did not record. ` +
                `This command is inflexa ${pkg.version} with API version ${API_VERSION}, from "${process.execPath}" (source). Run \`inflexa server stop\`, then try again.`,
        );
    });

    test("a server of API version 2 stops the command with both versions", async () => {
        const { opts, world } = machine();
        runServer(world, { ...DISCOVERY, apiVersion: 2 }, { ...STARTING, apiVersion: 2 });
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(e.type).toBe("api_mismatch");
        expect(describeServerError(e)).toContain(`inflexa ${pkg.version} with API version ${API_VERSION}`);
        expect(world.starts).toBe(0);
    });

    test("an older server with no active work is stopped, and the server of this version starts", async () => {
        const { opts, world } = machine();
        runServer(world, { ...DISCOVERY, pid: 7000, version: "0.0.1" }, { ...STARTING, version: "0.0.1" });
        world.onStart = () => {
            runServer(world);
            return ok(undefined);
        };
        expect((await ensureServer(opts))._unsafeUnwrap().state.version).toBe(pkg.version);
        expect([world.stops, world.starts]).toEqual([[7000], 1]);
        expect(world.notices.join("\n")).toContain(`is inflexa 0.0.1, and this command is inflexa ${pkg.version}`);
    });

    test("an older server with active work stays, and the client warns", async () => {
        const { opts, world } = machine();
        runServer(world, { ...DISCOVERY, version: "0.0.1" }, { ...STARTING, version: "0.0.1" });
        world.activity = BUSY;
        expect((await ensureServer(opts))._unsafeUnwrap().state.version).toBe("0.0.1");
        expect([world.stops, world.starts]).toEqual([[], 0]);
        expect(world.notices.join("\n")).toContain("It has active work (1 chat turn), thus it keeps running.");
    });

    test("a newer server is used, and nothing stops", async () => {
        const { opts, world } = machine();
        runServer(world, { ...DISCOVERY, version: "999.0.0" }, { ...STARTING, version: "999.0.0" });
        expect((await ensureServer(opts)).isOk()).toBe(true);
        expect([world.stops, world.starts]).toEqual([[], 0]);
    });

    test("with auto start off, an older server is used and never stopped", async () => {
        const { opts, world } = machine();
        runServer(world, { ...DISCOVERY, version: "0.0.1" }, { ...STARTING, version: "0.0.1" });
        expect((await ensureServer({ ...opts, autoStart: false })).isOk()).toBe(true);
        expect(world.stops).toEqual([]);
    });
});

describe("describeInstall", () => {
    test("a path with an escape character and a newline prints as a JSON string with no raw control character (scenario: A path with a control character)", () => {
        const described = describeInstall({ path: "/opt/x\u001b[31m\nbin/inflexa", channel: "homebrew" });
        expect(described).toBe('"/opt/x\\u001b[31m\\nbin/inflexa" (homebrew)');
        expect(Array.from(described, (char) => char.charCodeAt(0)).filter((code) => code < 0x20)).toEqual([]);
    });
});

describe("ensureServer: start", () => {
    test("a stale file is removed, then the client takes the lock, reads again, and starts one server", async () => {
        const { opts, world } = machine();
        world.file = { ...DISCOVERY, pid: 6666 };
        world.onStart = () => {
            runServer(world);
            return ok(undefined);
        };
        expect((await ensureServer(opts))._unsafeUnwrap().discovery).toEqual(DISCOVERY);
        expect(world.removed).toEqual([6666]);
        expect([world.lockTaken, world.starts, world.lockReleased]).toEqual([1, 1, 1]);
        expect(world.notices.join("\n")).toContain(opts.logPath);
    });

    test("a live pid whose port stays silent is a busy server: the client waits to the limit, and starts nothing", async () => {
        const { opts, world } = machine();
        world.file = BUSY_DISCOVERY;
        world.live.add(DISCOVERY.pid);
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "not_answering", discovery: BUSY_DISCOVERY, logPath: opts.logPath });
        if (e.type === "not_answering") expect(e.waitedMs).toBeGreaterThanOrEqual(opts.startWaitMs);
        expect(describeServerError(e)).toContain(`pid ${DISCOVERY.pid}, port ${DISCOVERY.port}) runs but did not answer`);
        expect([world.removed, world.lockTaken, world.starts]).toEqual([[], 0, 0]);
        expect(world.notices.join("\n")).toContain("It can be busy.");
    });

    test("a file with no start token and a silent live pid goes to the start, as the pid can be a different process", async () => {
        const { opts, world } = machine();
        world.file = DISCOVERY;
        world.live.add(DISCOVERY.pid);
        world.onStart = () => err("`inflexa server start` exited with code 1");
        expect((await ensureServer(opts))._unsafeUnwrapErr().type).toBe("start_failed");
        expect([world.removed, world.starts]).toEqual([[], 1]);
    });

    test("a busy server that answers within the limit is used, and nothing starts", async () => {
        const { opts, world } = machine();
        world.file = BUSY_DISCOVERY;
        world.live.add(DISCOVERY.pid);
        world.onSleep = (sleeps) => {
            if (sleeps === 5) world.listening.set(DISCOVERY.port, { state: STARTING });
        };
        expect((await ensureServer(opts))._unsafeUnwrap().discovery).toEqual(BUSY_DISCOVERY);
        expect([world.lockTaken, world.starts]).toEqual([0, 0]);
    });

    test("a busy server whose process ends in the wait is stale: the client starts one server", async () => {
        const { opts, world } = machine();
        world.file = BUSY_DISCOVERY;
        world.live.add(DISCOVERY.pid);
        world.onSleep = (sleeps) => {
            if (sleeps === 2) world.live.delete(DISCOVERY.pid);
        };
        world.onStart = () => {
            runServer(world);
            return ok(undefined);
        };
        expect((await ensureServer(opts)).isOk()).toBe(true);
        expect([world.removed, world.starts]).toEqual([[DISCOVERY.pid], 1]);
    });

    test("the read under the lock finds the server that a racing client started, and starts none", async () => {
        const { opts, world } = machine();
        const take = opts.acquireSpawnLock;
        const racing: EnsureServerOpts = {
            ...opts,
            acquireSpawnLock: () => {
                runServer(world);
                return take();
            },
        };
        expect((await ensureServer(racing)).isOk()).toBe(true);
        expect([world.starts, world.lockReleased]).toEqual([0, 1]);
    });

    test("a spawn lock that a different process holds starts nothing, and waits for the server of the holder", async () => {
        const { opts, world } = machine();
        world.lockHeldBy = 4321;
        world.onSleep = (sleeps) => {
            if (sleeps === 3) runServer(world);
        };
        expect((await ensureServer(opts)).isOk()).toBe(true);
        expect([world.starts, world.lockReleased]).toEqual([0, 0]);
    });

    test("a start that fails names the log file, and releases the lock", async () => {
        const { opts, world } = machine();
        world.onStart = () => err("`inflexa server start` exited with code 1");
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(e).toEqual({ type: "start_failed", detail: "`inflexa server start` exited with code 1", logPath: opts.logPath });
        expect(describeServerError(e)).toContain(`See its log: ${opts.logPath}`);
        expect(world.lockReleased).toBe(1);
    });

    test("a started server that never answers ends at the bound, and the error names the log file", async () => {
        const { opts } = machine();
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "start_timeout", logPath: opts.logPath });
        if (e.type === "start_timeout") expect(e.waitedMs).toBeGreaterThanOrEqual(opts.startWaitMs);
        expect(describeServerError(e)).toContain(opts.logPath);
    });

    test("with auto start off, no answer is `not_running`: no lock, no start, and the message names `inflexa server start`", async () => {
        const { opts, world } = machine();
        const e = (await ensureServer({ ...opts, autoStart: false }))._unsafeUnwrapErr();
        expect(e).toEqual({ type: "not_running", path: opts.discoveryPath });
        expect(describeServerError(e)).toContain("`inflexa server start`");
        expect([world.lockTaken, world.starts]).toEqual([0, 0]);
    });
});

describe("lookupServer", () => {
    test("tells a stale file from a silent server, and writes nothing", async () => {
        const { opts, world } = machine();
        world.file = DISCOVERY;
        expect((await lookupServer(opts))._unsafeUnwrap()).toEqual({ kind: "stale", discovery: DISCOVERY });
        world.live.add(DISCOVERY.pid);
        expect((await lookupServer(opts))._unsafeUnwrap()).toEqual({ kind: "silent", discovery: DISCOVERY });
        world.file = null;
        expect((await lookupServer(opts))._unsafeUnwrap()).toEqual({ kind: "none" });
        expect(world.removed).toEqual([]);
    });

    test("a file of a different machine id whose port answers with the token is a local server: the probe comes first", async () => {
        // The machine id can be missing or differ in a file of this machine, for example one copied from a backup.
        const { opts, world } = machine();
        const renamed: ServerDiscovery = { ...DISCOVERY, machine: "0123456789abcdef0123456789abcdef", host: "node-b" };
        runServer(world, renamed);
        expect((await lookupServer(opts))._unsafeUnwrap()).toEqual({ kind: "answering", discovery: renamed, state: STARTING });
    });

    test("a file of a different host is the server of that host: an error that names the host and the file, and no probe", async () => {
        const { opts, world } = machine();
        world.file = { ...DISCOVERY, machine: "0123456789abcdef0123456789abcdef", host: "node-b" };
        const e = (await lookupServer(opts))._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "other_host", host: "node-b", path: opts.discoveryPath });
        expect(describeServerError(e)).toContain(`If that host is gone, remove ${opts.discoveryPath}.`);
        expect((await ensureServer(opts))._unsafeUnwrapErr().type).toBe("other_host");
        expect([world.removed, world.lockTaken, world.starts]).toEqual([[], 0, 0]);
    });

    test("a live pid with a different start time is a reused pid: the file is stale", async () => {
        // After a reboot, the pid of the old server can name a different live process.
        const { opts, world } = machine();
        const other = Bun.spawn(["sleep", "60"]);
        try {
            const reused: ServerDiscovery = { ...DISCOVERY, pid: other.pid, machine: machineId(), host: hostname(), processStart: "a start before the reboot" };
            world.file = reused;
            const found = await lookupServer({ ...opts, isProcessAlive });
            expect(found._unsafeUnwrap()).toEqual({ kind: "stale", discovery: reused });
        } finally {
            other.kill();
            await other.exited;
        }
    });

    test("a discovery file that cannot be read is an error that names the path", async () => {
        const { opts } = machine();
        const e = (await lookupServer({ ...opts, readDiscovery: () => err({ type: "io_failed", op: "read", cause: new Error("EACCES") }) }))._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "discovery_unreadable", path: opts.discoveryPath });
    });
});

// The real O_EXCL lock of `lib/lock.ts`, under the key that `ensureServer` takes in production.
describe("the server-spawn lock", () => {
    beforeEach(() => {
        assertTestSandbox(env.locksDir);
    });
    afterEach(() => {
        rmSync(instanceLockPath(SERVER_SPAWN_LOCK_KEY), { force: true });
    });

    test("a client finds the lock of a live client, starts nothing, and connects to the server of that client", async () => {
        mkdirSync(dirname(instanceLockPath(SERVER_SPAWN_LOCK_KEY)), { recursive: true });
        // The parent of this test process lives for the whole test, thus it reads as a live holder.
        writeFileSync(instanceLockPath(SERVER_SPAWN_LOCK_KEY), JSON.stringify(processIdentity(process.ppid)));
        const { opts, world } = machine();
        world.onSleep = (sleeps) => {
            if (sleeps === 2) runServer(world);
        };
        const real: EnsureServerOpts = {
            ...opts,
            acquireSpawnLock: () => acquireInstanceLock(SERVER_SPAWN_LOCK_KEY),
            releaseSpawnLock: () => releaseInstanceLock(SERVER_SPAWN_LOCK_KEY),
        };
        expect((await ensureServer(real)).isOk()).toBe(true);
        expect(world.starts).toBe(0);
    });

    test("a free lock is taken for the start, and released after it", async () => {
        const { opts, world } = machine();
        let heldDuringStart = false;
        world.onStart = () => {
            heldDuringStart = readFileSync(instanceLockPath(SERVER_SPAWN_LOCK_KEY), "utf8") === JSON.stringify(processIdentity(process.pid));
            runServer(world);
            return ok(undefined);
        };
        const real: EnsureServerOpts = {
            ...opts,
            acquireSpawnLock: () => acquireInstanceLock(SERVER_SPAWN_LOCK_KEY),
            releaseSpawnLock: () => releaseInstanceLock(SERVER_SPAWN_LOCK_KEY),
        };
        expect((await ensureServer(real)).isOk()).toBe(true);
        expect(heldDuringStart).toBe(true);
        expect(existsSync(instanceLockPath(SERVER_SPAWN_LOCK_KEY))).toBe(false);
    });
});

describe("startDetachedServer", () => {
    // Far below the 45 s start wait of the command, and far above the start of a Bun child that imports the client.
    const EXIT_LIMIT_MS = 5_000;

    test("the process of the client exits at once when `inflexa server start` exits: the start wait keeps no timer", async () => {
        const fastExit = Bun.which("true");
        expect(fastExit).not.toBeNull();
        // `selfInvocation` puts `process.execPath` first, thus the child spawns `true` and never the CLI: no
        // `inflexa server start` runs, and no server starts. The guard stops the child if that does not hold.
        const script = `
            process.execPath = ${JSON.stringify(fastExit)};
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { selfInvocation } = await import(${JSON.stringify(srcPath("lib/self_invocation.ts"))});
            if (selfInvocation([])[0] !== ${JSON.stringify(fastExit)}) {
                console.log("UNSAFE=" + JSON.stringify(selfInvocation([])));
                process.exit(3);
            }
            const { startDetachedServer } = await import(${JSON.stringify(srcPath("client/server.ts"))});
            const started = await startDetachedServer();
            console.log("STARTED=" + JSON.stringify(started.isOk() ? "ok" : started.error));
        `;
        const begin = Date.now();
        const child = await runStackChild(script, { vars: { INFLEXA_SERVER_FILE: "server.test.json" }, killAfterMs: EXIT_LIMIT_MS });
        const elapsedMs = Date.now() - begin;
        const started = child.stdout.split("\n").find((line) => line.startsWith("STARTED="));
        expect({ started, exitCode: child.exitCode, exitedBeforeLimit: elapsedMs < EXIT_LIMIT_MS }).toEqual({
            started: 'STARTED="ok"',
            exitCode: 0,
            exitedBeforeLimit: true,
        });
    }, 15_000);
});
