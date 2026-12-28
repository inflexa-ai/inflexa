import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { err, ok, okAsync, type Result } from "neverthrow";

import pkg from "../../../package.json";
import { API_VERSION, type ServerActivity, type ServerDiscovery, type ServerState } from "../../api/server.ts";
import { describeCause } from "../../lib/cause.ts";
import { env, printable } from "../../lib/env.ts";
import { SERVER_PROOF_PATH, serverProof } from "../../lib/server_proof.ts";
import {
    acquireInstanceLock,
    foreignHost,
    instanceLockPath,
    isProcessAlive,
    machineId,
    processIdentity,
    readLockFile,
    releaseInstanceLock,
    SERVER_SPAWN_LOCK_KEY,
    SETUP_RUN_LOCK_KEY,
} from "../../lib/lock.ts";
import { replaceProperty } from "../../test_support/replace_property.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { runStackChild, srcPath } from "../../test_support/stack_child.ts";
import { readServerDiscovery } from "../api.ts";
import {
    claimSetupRun,
    describeInstall,
    describeServerError,
    ensureServer,
    fetchServerState,
    lookupServer,
    refuseWhileServerAnswers,
    requestServerBoot,
    serverOnOtherPortProblem,
    type EnsureServerOpts,
} from "../server.ts";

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

const IDLE: ServerActivity = { stopping: null, turns: 0, durable: { state: "counted", runs: 0 } };
const BUSY: ServerActivity = { stopping: null, turns: 1, durable: { state: "counted", runs: 0 } };

const STARTING: ServerState = {
    version: pkg.version,
    apiVersion: API_VERSION,
    startedAt: DISCOVERY.startedAt,
    phase: "starting",
    boot: { attemptStartedAt: DISCOVERY.startedAt, step: null, done: [] },
    setupBusy: false,
    stopping: null,
};
const FAILED: ServerState = {
    version: pkg.version,
    apiVersion: API_VERSION,
    startedAt: DISCOVERY.startedAt,
    phase: "failed",
    bootError: { code: "infra_unready", message: "y", detailLines: [] },
    attemptStartedAt: DISCOVERY.startedAt,
    failedAt: DISCOVERY.startedAt,
    failedStep: null,
    setupBusy: false,
    stopping: null,
};

type MachineWorld = {
    file: ServerDiscovery | null;
    activity: ServerActivity;
    /** The body of each other route, by its path. */
    bodies: Map<string, unknown>;
    stops: number[];
    /** The path of each request that a listener got. */
    requests: string[];
    /** `hangs`: the port takes the probe and gives no answer until the probe limit aborts it. */
    listening: Map<number, { state: ServerState; status?: number; hangs?: true }>;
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
        bodies: new Map<string, unknown>(),
        stops: [],
        requests: [],
        listening: new Map<number, { state: ServerState; status?: number; hangs?: true }>(),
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
        // As the real rule: this machine cannot probe a process of a different one, thus it counts as alive.
        isProcessAlive: (process) => foreignHost(process) !== null || world.live.has(process.pid),
        fetch: (url, init) => {
            const { port: portText, pathname, searchParams } = new URL(url);
            const port = Number(portText);
            const listener = world.listening.get(port);
            if (listener === undefined) return Promise.reject(new Error("ECONNREFUSED"));
            world.requests.push(pathname);
            if (listener.hangs === true) {
                return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
            }
            // A `status` is the answer of a different program to each request, the proof too.
            if (pathname === SERVER_PROOF_PATH && listener.status === undefined && world.file !== null) {
                return Promise.resolve(new Response(serverProof(world.file.token, port, searchParams.get("nonce") ?? "")));
            }
            if (pathname === "/api/v1/server/activity") return Promise.resolve(Response.json(world.activity));
            if (pathname === "/api/v1/server/shutdown") {
                const pid = world.file?.pid ?? -1;
                world.stops.push(pid);
                world.listening.delete(port);
                world.live.delete(pid);
                world.file = null;
                return Promise.resolve(Response.json({ mode: "drain", activeTurns: 0 }, { status: 202 }));
            }
            const own = world.bodies.get(pathname);
            if (own !== undefined) return Promise.resolve(Response.json(own));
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
        signalStop: () => false,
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

    test("a listener with no proof is not used, it gets no other request, and nothing starts", async () => {
        const { opts, world } = machine();
        runServer(world);
        world.listening.set(DISCOVERY.port, { state: STARTING, status: 401 });
        const e = (await ensureServer(opts))._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "unproven" });
        expect(describeServerError(e)).toContain("run `inflexa server stop`, then start it again");
        expect(world.requests).toEqual([SERVER_PROOF_PATH]);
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

    describe("an older server with a run that waits", () => {
        const [R1, R2, A1] = ["50c2717f-31d3-459d-b486-8c2ae29286ba", "9ce987c5-6ec2-4ad3-8cd9-e8c26c972bdf", "01a2b8db-8aff-7486-b8a3-9be9223fe496"];
        const runs = (count: number): ServerActivity => ({ stopping: null, turns: 0, durable: { state: "counted", runs: count } });
        const step = (stepId: string, status: string) => ({ stepId, status });
        const waitOf = (stepId: string, state = "paused") => ({ workflowId: `${R1}-1`, waiter: { kind: "step", stepId }, state, attempt: 0 });
        const work = (workId: string, waiting: unknown = [waitOf("T1S2")]) => ({ workId, kind: "run", analysisId: A1, waiting });
        const list = (...pausedWork: unknown[]) => ({ pausedWork, total: pausedWork.length, page: 0, perPage: 100, hasMore: false });
        const run = { status: "running", planTitle: "Three\u001B[2K steps", steps: [step("T1S1", "completed"), step("T1S2", "running")] };

        /** The lines of the client beside an older server that gives `paused` as its list, and `bodies` as its runs. */
        async function noticesOf(activity: ServerActivity, paused: unknown, bodies: Record<string, unknown>): Promise<string> {
            const { opts, world } = machine();
            runServer(world, { ...DISCOVERY, version: "0.0.1" }, { ...STARTING, version: "0.0.1" });
            world.activity = activity;
            world.bodies.set("/api/v1/paused-work", paused);
            for (const [id, body] of Object.entries(bodies)) world.bodies.set(`/api/v1/analyses/${A1}/run/${id}`, body);
            expect((await ensureServer(opts))._unsafeUnwrap().state.version).toBe("0.0.1");
            expect([world.stops, world.starts]).toEqual([[], 0]);
            return world.notices.join("\n");
        }

        test("only a paused run: the line names it and gives the resume and the stop", async () => {
            const line = await noticesOf(runs(1), list(work(R1)), { [R1]: run });
            expect(line).toContain(`Only a paused run holds it: "Three[2K steps" (run ${R1}).`);
            expect(line).toContain("Resume the run in the Inflexa window that is still open");
            expect(line).toContain("run `inflexa server stop`");
            expect(line).toContain("a retry keeps each complete step");
            expect(line).not.toContain("when the work ends");
        });

        test("only paused runs: the line names each one, and a paused synthesis is a paused run", async () => {
            const synthesis = { workflowId: R2, waiter: { kind: "synthesis" }, state: "paused", attempt: 0 };
            const bodies = { [R1]: run, [R2]: { status: "running", planTitle: null, steps: [step("T1S1", "completed"), step("synthesis", "running")] } };
            const line = await noticesOf(runs(2), list(work(R1), work(R2, [synthesis])), bodies);
            expect(line).toContain(`Only paused runs hold it: "Three[2K steps" (run ${R1}), run ${R2}.`);
        });

        test.each<[string, ServerActivity, unknown, Record<string, unknown>]>([
            ["a run that works beside a paused one", runs(2), list(work(R1)), { [R1]: run }],
            ["a paused run with another step that works", runs(1), list(work(R1)), { [R1]: { ...run, steps: [...run.steps, step("T1S3", "running")] } }],
            ["a run that tries again on its own", runs(1), list(work(R1, [waitOf("T1S2", "retrying")])), { [R1]: run }],
            ["a run with no wait", runs(1), list(work(R1, [])), { [R1]: { ...run, steps: [] } }],
            ["a wait of a kind that no run has", runs(1), list(work(R1, [{ ...waitOf("T1S2"), waiter: { kind: "turn", stepId: "T1S2" } }])), { [R1]: run }],
            ["a run that ended after the list", runs(1), list(work(R1)), { [R1]: { ...run, status: "completed", steps: [] } }],
            ["one paused run that comes two times beside a run that works", runs(2), list(work(R1), work(R1)), { [R1]: run }],
            ["a chat turn beside a paused run", { ...runs(1), turns: 1 }, list(work(R1)), { [R1]: run }],
            ["a list of another form", runs(1), { items: [] }, {}],
            ["a run of another form", runs(1), list(work(R1)), { [R1]: { status: "running" } }],
            ["an id that is no id", runs(1), list(work("..")), {}],
        ])("%s keeps the line about active work", async (_kind, activity, paused, bodies) => {
            expect(await noticesOf(activity, paused, bodies)).toContain("Run `inflexa server stop` when the work ends.");
        });
    });

    test("an older production server on the former port 8431 with active work stays, and the client uses it on 8431 through its discovery file (scenario: A server of the former version keeps its port until it stops)", async () => {
        const { opts, world } = machine();
        const former: ServerDiscovery = { ...DISCOVERY, port: 8431, channel: "production", version: "0.0.1" };
        runServer(world, former, { ...STARTING, version: "0.0.1" });
        world.activity = BUSY;
        expect((await ensureServer(opts))._unsafeUnwrap()).toEqual({ discovery: former, state: { ...STARTING, version: "0.0.1" } });
        expect([world.stops, world.starts, world.removed, world.file]).toEqual([[], 0, [], former]);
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
        expect(describeServerError(e)).toContain(`See its log: ${printable(opts.logPath)}`);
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
        expect((await lookupServer(opts))._unsafeUnwrap()).toEqual({ kind: "silent", discovery: DISCOVERY, probe: "unreachable" });
        world.listening.set(DISCOVERY.port, { state: STARTING, hangs: true });
        expect((await lookupServer({ ...opts, probeTimeoutMs: 5 }))._unsafeUnwrap()).toEqual({ kind: "silent", discovery: DISCOVERY, probe: "aborted" });
        world.listening.delete(DISCOVERY.port);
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
        expect(describeServerError(e)).toContain(`If that host is gone, remove ${printable(opts.discoveryPath)}.`);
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

/** What `process.exit` throws in a test, so that a `fail` of `lib/cli.ts` ends the call and not the test process. */
class ExitCalled extends Error {
    constructor(readonly code: string | number | null | undefined) {
        super(`process.exit(${String(code)})`);
    }
}

/**
 * The message of the `fail` that `run` reached, or `null` when `run` returned. `fail` prints the message to stderr,
 * then calls `process.exit(1)`. The two are replaced until the end of the test.
 */
async function failureOf(run: () => Promise<void>): Promise<string | null> {
    const printed: string[] = [];
    replaceProperty(console, "error", (message?: unknown) => {
        printed.push(describeCause(message));
    });
    replaceProperty(process, "exit", (code?: string | number | null) => {
        throw new ExitCalled(code);
    });
    try {
        await run();
        return null;
    } catch (cause) {
        if (!(cause instanceof ExitCalled)) throw cause;
        expect(cause.code).toBe(1);
        return printed.join("\n");
    }
}

// `inflexa up` and `inflexa setup` move the containers of the stack. A server of the former production ports (8431)
// still uses the containers on the former ports, thus the two commands refuse while it lives. The production server
// port of this build is 28431.
describe("serverOnOtherPortProblem", () => {
    const FORMER: ServerDiscovery = { ...DISCOVERY, port: 8431, channel: "production" };
    const OWN_PORT = 28431;

    function refusal(command: string): string {
        return (
            `An Inflexa server runs on port 8431 (pid ${FORMER.pid}), and this inflexa uses port ${OWN_PORT}. ` +
            `\`${command}\` would move the containers that server uses. Stop it with \`inflexa server stop\`, then run \`${command}\` again.`
        );
    }

    test("a live server on the former port stops `inflexa up` and `inflexa setup` with its pid, its port, and `inflexa server stop` (scenario: A server on the former port stops the command)", async () => {
        for (const command of ["inflexa up", "inflexa setup"]) {
            const { opts, world } = machine();
            runServer(world, FORMER);
            expect(await serverOnOtherPortProblem(command, opts, OWN_PORT)).toBe(refusal(command));
            expect([world.stops, world.removed, world.starts]).toEqual([[], [], 0]);
            expect(world.file).toEqual(FORMER);
        }
    });

    test("a server on the former port that does not answer, or that refuses the probe with a live pid, lives, and stops the command too", async () => {
        const silent = machine();
        silent.world.file = FORMER;
        silent.world.live.add(FORMER.pid);
        expect(await serverOnOtherPortProblem("inflexa up", silent.opts, OWN_PORT)).toBe(refusal("inflexa up"));

        const refusing = machine();
        refusing.world.file = FORMER;
        refusing.world.live.add(FORMER.pid);
        refusing.world.listening.set(FORMER.port, { state: STARTING, status: 401 });
        expect(await serverOnOtherPortProblem("inflexa up", refusing.opts, OWN_PORT)).toBe(refusal("inflexa up"));
    });

    test("a file of a dead server on 8431, where a different program answers the probe with an error, is stale and does not stop the command (scenario: A stale discovery file does not stop the command)", async () => {
        const { opts, world } = machine();
        world.file = FORMER;
        world.listening.set(FORMER.port, { state: STARTING, status: 401 });
        expect(await serverOnOtherPortProblem("inflexa up", opts, OWN_PORT)).toBeNull();
        expect([world.file, world.removed, world.stops]).toEqual([FORMER, [], []]);
    });

    test("a live server on the own port passes: it uses the same stack ports", async () => {
        const { opts, world } = machine();
        runServer(world, { ...FORMER, port: OWN_PORT });
        expect(await serverOnOtherPortProblem("inflexa up", opts, OWN_PORT)).toBeNull();
    });

    test("no discovery file, and a file of a gone server, pass, and the stale file stays", async () => {
        const none = machine();
        expect(await serverOnOtherPortProblem("inflexa up", none.opts, OWN_PORT)).toBeNull();

        const stale = machine();
        stale.world.file = FORMER;
        expect(await serverOnOtherPortProblem("inflexa up", stale.opts, OWN_PORT)).toBeNull();
        expect([stale.world.file, stale.world.removed]).toEqual([FORMER, []]);
    });

    test("with no own port (a dev build, or INFLEXA_SERVER_FILE names the server) a live server on another port does not stop the command (scenario: A dev build does not check the port of the server)", async () => {
        const { opts, world } = machine();
        runServer(world, FORMER);
        expect(await serverOnOtherPortProblem("inflexa up", opts, null)).toBeNull();
    });

    test("a discovery file that cannot be read stops the command with an error that names the file", async () => {
        const { opts } = machine();
        const unreadable = { ...opts, readDiscovery: () => err({ type: "io_failed" as const, op: "read" as const, cause: new Error("EACCES") }) };
        expect(await serverOnOtherPortProblem("inflexa up", unreadable, OWN_PORT)).toBe(
            `Could not read the server discovery file ${printable(opts.discoveryPath)} (Error: EACCES).`,
        );
    });

    test("a discovery file of a different host stops the command with an error that names the file and the host (scenario: A discovery file of a different host stops the command)", async () => {
        for (const command of ["inflexa up", "inflexa setup"]) {
            const { opts, world } = machine();
            world.file = { ...FORMER, machine: "0123456789abcdef0123456789abcdef", host: "node-b" };
            expect(await serverOnOtherPortProblem(command, opts, OWN_PORT)).toBe(
                `The Inflexa server of this data folder runs on the host node-b (pid ${FORMER.pid}), which shares the folder. ` +
                    `Stop Inflexa on node-b (\`inflexa server stop\` there). If that host is gone, remove ${printable(opts.discoveryPath)}.`,
            );
            expect([world.removed, world.starts]).toEqual([[], 0]);
        }
    });
});

// `inflexa down` stops the containers under any server, thus it refuses for a server on each port.
describe("refuseWhileServerAnswers", () => {
    test("a live server stops the command with its pid and its port", async () => {
        const { opts, world } = machine();
        runServer(world);
        expect(await failureOf(() => refuseWhileServerAnswers("inflexa down", opts))).toBe(
            `An Inflexa server runs (pid ${DISCOVERY.pid}, port ${DISCOVERY.port}). Stop it with \`inflexa server stop\`, then run \`inflexa down\` again.`,
        );
    });

    test("with no discovery file, a listener on the server port of this channel stops the command", async () => {
        const { opts, world } = machine();
        world.listening.set(env.serverPort, { state: STARTING });
        expect(await failureOf(() => refuseWhileServerAnswers("inflexa down", opts))).toBe(
            `A server answers at http://127.0.0.1:${env.serverPort}, the port of the Inflexa server. Stop it first, then run \`inflexa down\` again.`,
        );
    });

    test("with no server and no listener the command passes", async () => {
        const { opts } = machine();
        expect(await failureOf(() => refuseWhileServerAnswers("inflexa down", opts))).toBeNull();
    });

    test("a file of a dead server whose port a different program holds, and that answers with an error, does not stop the command", async () => {
        const { opts, world } = machine();
        const stale: ServerDiscovery = { ...DISCOVERY, port: 8431 };
        expect(env.serverPort).not.toBe(stale.port);
        world.file = stale;
        world.listening.set(stale.port, { state: STARTING, status: 401 });
        expect(await failureOf(() => refuseWhileServerAnswers("inflexa down", opts))).toBeNull();
    });

    test("a discovery file that cannot be read stops the command with an error that names the file", async () => {
        const { opts } = machine();
        const unreadable = { ...opts, readDiscovery: () => err({ type: "io_failed" as const, op: "read" as const, cause: new Error("EACCES") }) };
        expect(await failureOf(() => refuseWhileServerAnswers("inflexa down", unreadable))).toBe(
            `Could not read the server discovery file ${printable(opts.discoveryPath)} (Error: EACCES).`,
        );
    });
});

// The real marker of `lib/lock.ts` under the key of a setup run, and a server in memory.
describe("claimSetupRun", () => {
    const marker = (): string => instanceLockPath(SETUP_RUN_LOCK_KEY);
    const SETUP_REQUIRED: ServerState = { ...FAILED, phase: "setup_required", missing: ["postgres"], postgresJob: null };
    const READY: ServerState = { ...FAILED, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "claude-test" } };

    beforeEach(() => {
        assertTestSandbox(env.locksDir);
        rmSync(marker(), { force: true });
    });
    afterEach(() => {
        rmSync(marker(), { force: true });
    });

    test("a server that boots refuses the run, and the marker is gone (scenario: A setup run does not start while the server boots)", async () => {
        const { opts, world } = machine();
        runServer(world, DISCOVERY, STARTING);
        const listeners = process.listenerCount("SIGINT");

        expect((await claimSetupRun("inflexa setup", opts))._unsafeUnwrapErr()).toBe(
            `An Inflexa server boots now (pid ${DISCOVERY.pid}). Its boot reads the settings that \`inflexa setup\` writes. Run \`inflexa setup\` again when the boot ends.`,
        );
        expect(existsSync(marker())).toBe(false);
        expect(process.listenerCount("SIGINT")).toBe(listeners);
    });

    test("Ctrl+C has its handler for the whole time that the marker is on disk, thus it never leaves the marker", async () => {
        const { opts } = machine();
        const markerAt: [string, boolean][] = [];
        const onAdd = (event: string | symbol): void => {
            if (event === "SIGINT") markerAt.push(["handler added", existsSync(marker())]);
        };
        process.on("newListener", onAdd);
        // Bun gives no `removeListener` event for the process.
        const removal = spyOn(process, "off").mockImplementation((...args: Parameters<typeof process.off>) => {
            if (args[0] === "SIGINT") markerAt.push(["handler removed", existsSync(marker())]);
            return process.removeListener(...args);
        });
        try {
            const release = (await claimSetupRun("inflexa setup", opts))._unsafeUnwrap();
            markerAt.push(["claimed", existsSync(marker())]);
            release();
        } finally {
            removal.mockRestore();
            process.off("newListener", onAdd);
        }

        expect(markerAt).toEqual([
            ["handler added", false],
            ["claimed", true],
            ["handler removed", false],
        ]);
    });

    test("a server whose state is not known refuses the run: a silent server, a file that cannot be read, a server of a different host, and a refusing listener of a live pid", async () => {
        const silent = machine();
        silent.world.file = BUSY_DISCOVERY;
        silent.world.live.add(BUSY_DISCOVERY.pid);
        expect((await claimSetupRun("inflexa setup", silent.opts))._unsafeUnwrapErr()).toBe(
            `An Inflexa server runs (pid ${DISCOVERY.pid}) and does not answer, thus its boot phase is not known. Run \`inflexa setup\` again when it answers.`,
        );

        const unreadable = machine();
        const unreadableOpts = {
            ...unreadable.opts,
            readDiscovery: () => err({ type: "io_failed" as const, op: "read" as const, cause: new Error("EACCES") }),
        };
        expect((await claimSetupRun("inflexa setup", unreadableOpts))._unsafeUnwrapErr()).toBe(
            `Could not read the server discovery file ${printable(unreadable.opts.discoveryPath)} (Error: EACCES).`,
        );

        const otherHost = machine();
        otherHost.world.file = { ...DISCOVERY, machine: "0123456789abcdef0123456789abcdef", host: "node-b" };
        expect((await claimSetupRun("inflexa setup", otherHost.opts))._unsafeUnwrapErr()).toContain("node-b");

        const refusing = machine();
        refusing.world.file = DISCOVERY;
        refusing.world.live.add(DISCOVERY.pid);
        refusing.world.listening.set(DISCOVERY.port, { state: STARTING, status: 401 });
        expect((await claimSetupRun("inflexa setup", refusing.opts)).isErr()).toBe(true);

        expect(existsSync(marker())).toBe(false);
    });

    test("a server of a different API version refuses the run", async () => {
        const older = machine();
        runServer(older.world, DISCOVERY, { ...FAILED, apiVersion: API_VERSION - 1 });
        expect((await claimSetupRun("inflexa setup", older.opts))._unsafeUnwrapErr()).toBe(
            `The Inflexa server (pid ${DISCOVERY.pid}) speaks API version ${API_VERSION - 1}, and this inflexa speaks ${API_VERSION}. ` +
                "That server does not wait for `inflexa setup`. Stop it with `inflexa server stop`, then run `inflexa setup` again.",
        );
        expect(existsSync(marker())).toBe(false);
    });

    test("a server that runs a setup step refuses the run, in each phase that shows the step (scenario: A setup run does not start while a setup step of the server runs)", async () => {
        // `failed` shows no Postgres job, thus only `setupBusy` tells the run that a job of a failed server writes the settings.
        for (const state of [
            { ...SETUP_REQUIRED, setupBusy: true },
            { ...FAILED, setupBusy: true },
        ]) {
            const { opts, world } = machine();
            runServer(world, DISCOVERY, state);
            expect((await claimSetupRun("inflexa setup", opts))._unsafeUnwrapErr()).toBe(
                `The Inflexa server (pid ${DISCOVERY.pid}) runs a setup step: an engine selection, a Postgres job, or a start of the proxy. Run \`inflexa setup\` again when the step ends.`,
            );
            expect(existsSync(marker())).toBe(false);
        }
    });

    test("a server whose file has no start token, and whose port takes the probe and does not answer, refuses the run", async () => {
        // On Windows a discovery file never has a start token. A port that takes the probe is a live server, not a reused pid.
        const { opts, world } = machine();
        world.file = DISCOVERY;
        world.live.add(DISCOVERY.pid);
        world.listening.set(DISCOVERY.port, { state: STARTING, hangs: true });

        expect((await claimSetupRun("inflexa setup", { ...opts, probeTimeoutMs: 5 }))._unsafeUnwrapErr()).toBe(
            `An Inflexa server runs (pid ${DISCOVERY.pid}) and does not answer, thus its boot phase is not known. Run \`inflexa setup\` again when it answers.`,
        );
        expect(existsSync(marker())).toBe(false);
    });

    test("a marker that cannot be written refuses the run", async () => {
        const { opts } = machine();
        mkdirSync(env.locksDir, { recursive: true });
        chmodSync(env.locksDir, 0o500);
        try {
            expect((await claimSetupRun("inflexa setup", opts))._unsafeUnwrapErr()).toStartWith(
                `The marker of the setup run, ${printable(marker())}, does not hold this run: the write failed`,
            );
        } finally {
            chmodSync(env.locksDir, 0o700);
        }
        expect(existsSync(marker())).toBe(false);
    });

    test("no server, a stale file, a silent file with no start token whose port takes no probe, a refusing listener of a dead pid, or a server in a phase other than `starting` lets the run hold the marker until the release", async () => {
        const cases: ((world: MachineWorld) => void)[] = [
            () => undefined,
            (world) => (world.file = DISCOVERY),
            (world) => {
                // A silent file with no start token, and no listener on its port, names a pid that a different process can hold now.
                world.file = DISCOVERY;
                world.live.add(DISCOVERY.pid);
            },
            (world) => {
                world.file = DISCOVERY;
                world.listening.set(DISCOVERY.port, { state: STARTING, status: 401 });
            },
            (world) => runServer(world, DISCOVERY, READY),
            (world) => runServer(world, DISCOVERY, FAILED),
            (world) => runServer(world, DISCOVERY, SETUP_REQUIRED),
        ];
        const listeners = process.listenerCount("SIGINT");
        for (const arrange of cases) {
            const { opts, world } = machine();
            arrange(world);

            const release = (await claimSetupRun("inflexa setup", opts))._unsafeUnwrap();
            expect(readLockFile(marker())._unsafeUnwrap()?.holder?.pid).toBe(process.pid);
            expect(process.listenerCount("SIGINT")).toBe(listeners + 1);

            release();
            expect(existsSync(marker())).toBe(false);
            expect(process.listenerCount("SIGINT")).toBe(listeners);
        }
    });

    test("a marker of this pid with the start of a process that is gone refuses the run, and the release removes it, thus the next run holds", async () => {
        const { opts } = machine();
        mkdirSync(env.locksDir, { recursive: true });
        writeFileSync(marker(), JSON.stringify({ ...processIdentity(process.pid), start: "the start of a process that is gone" }));

        expect((await claimSetupRun("inflexa setup", opts))._unsafeUnwrapErr()).toContain("the file held a process that is gone");
        expect(existsSync(marker())).toBe(false);
        const release = (await claimSetupRun("inflexa setup", opts))._unsafeUnwrap();
        release();
    });

    test("a second run refuses while a live run holds the marker, and the marker of the first run stays", async () => {
        const { opts } = machine();
        mkdirSync(env.locksDir, { recursive: true });
        const first = JSON.stringify(processIdentity(process.ppid));
        writeFileSync(marker(), first);
        const listeners = process.listenerCount("SIGINT");

        expect((await claimSetupRun("inflexa setup", opts))._unsafeUnwrapErr()).toBe(
            `An \`inflexa setup\` run holds the setup (pid ${process.ppid}). Run \`inflexa setup\` again when it ends.`,
        );
        expect(readFileSync(marker(), "utf8")).toBe(first);
        expect(process.listenerCount("SIGINT")).toBe(listeners);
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

/** True when `text` holds a character that a terminal acts on or does not show. */
function holdsInvisible(text: string): boolean {
    return text.split("").some((char) => char < " " || (char >= "\u007f" && char <= "\u009f") || char === "\u202e");
}

describe("the text of the server that a client prints (scenario: A discovery file with an escape sequence)", () => {
    test("the version and the host of a discovery file are clean after the read, thus the message of a different host holds no escape", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-discovery-"));
        try {
            const path = join(dir, "server.dev.json");
            const hostile = { ...DISCOVERY, machine: "0123456789abcdef0123456789abcdef", host: "node-b\u001b[2J\u202e", version: "1.0.0\u009b31m" };
            writeFileSync(path, JSON.stringify(hostile));
            const read = readServerDiscovery(path)._unsafeUnwrap();
            expect([read?.host, read?.version]).toEqual(["node-b[2J", "1.0.031m"]);
            const { opts } = machine();
            const e = (await lookupServer({ ...opts, discoveryPath: path, readDiscovery: readServerDiscovery }))._unsafeUnwrapErr();
            expect(e.type).toBe("other_host");
            expect(holdsInvisible(describeServerError(e))).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("the version of the server state is clean after the read (scenario: A server state with an escape sequence)", async () => {
        const opts = {
            discover: () => okAsync({ baseUrl: "http://127.0.0.1:8436", token: "tok" }),
            fetch: () => Promise.resolve(Response.json({ ...STARTING, version: "0.1.0\u009b2J" })),
        };
        expect((await fetchServerState(opts))._unsafeUnwrap().version).toBe("0.1.02J");
    });

    test("the boot error of a failed server state is clean after the read, and keeps its em dash", async () => {
        const failed: ServerState = {
            ...FAILED,
            bootError: { code: "embedding_probe_failed", message: "probe failed — response body: \u001b[2Jok\u202e", detailLines: ["at \u009b31mendpoint"] },
        };
        const opts = { discover: () => okAsync({ baseUrl: "http://127.0.0.1:8436", token: "tok" }), fetch: () => Promise.resolve(Response.json(failed)) };
        const state = (await fetchServerState(opts))._unsafeUnwrap();
        expect(state.phase === "failed" ? state.bootError : null).toEqual({
            code: "embedding_probe_failed",
            message: "probe failed — response body: [2Jok",
            detailLines: ["at 31mendpoint"],
        });
    });

    test("the state of a boot request is clean after the read", async () => {
        const opts = {
            discover: () => okAsync({ baseUrl: "http://127.0.0.1:8436", token: "tok" }),
            fetch: () => Promise.resolve(Response.json({ ...STARTING, version: "0.1.0\u009b2J\u202e" }, { status: 202 })),
        };
        expect((await requestServerBoot(opts))._unsafeUnwrap().version).toBe("0.1.02J");
    });

    test("the message of a boot error keeps the break between its lines", async () => {
        const failed: ServerState = {
            ...FAILED,
            bootError: { code: "embedding_probe_failed", message: "The embedder did not answer.\r\nRun \u001b[2Jinflexa setup.", detailLines: [] },
        };
        const opts = { discover: () => okAsync({ baseUrl: "http://127.0.0.1:8436", token: "tok" }), fetch: () => Promise.resolve(Response.json(failed)) };
        const state = (await fetchServerState(opts))._unsafeUnwrap();
        expect(state.phase === "failed" ? state.bootError.message : null).toBe("The embedder did not answer.\nRun [2Jinflexa setup.");
    });

    test("the model of a ready server state is clean after the read", async () => {
        const ready: ServerState = {
            version: pkg.version,
            apiVersion: API_VERSION,
            startedAt: DISCOVERY.startedAt,
            phase: "ready",
            connection: { provider: "open\u202eai", mode: "direct", model: "gpt-\u001b[2J\u202e5" },
            stopping: null,
        };
        const opts = { discover: () => okAsync({ baseUrl: "http://127.0.0.1:8436", token: "tok" }), fetch: () => Promise.resolve(Response.json(ready)) };
        const state = (await fetchServerState(opts))._unsafeUnwrap();
        expect(state.phase === "ready" ? [state.connection.provider, state.connection.model] : null).toEqual(["openai", "gpt-[2J5"]);
    });
});
