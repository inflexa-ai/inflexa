import { afterEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { err, ok, type Result } from "neverthrow";

import { API_VERSION, type ServerBootError, type ServerBootState } from "../../api/server.ts";
import type { PostgresJob, SetupStepId } from "../../api/setup.ts";
import * as harnessConfig from "../../modules/harness/config.ts";
import * as harnessRuntime from "../../modules/harness/runtime.ts";
import * as configModule from "../../lib/config.ts";
import * as container from "../../lib/container.ts";
import { EngineNotReadyError, type ContainerRuntime, type EngineFault, type EngineStartOpts } from "../../lib/container.ts";
import { env, resolveModelApiKey } from "../../lib/env.ts";
import * as setup from "../../modules/infra/setup.ts";
import {
    bootServerRuntime,
    createServerBoot,
    DEFAULT_SERVER_BOOT_OPTS,
    type BootedRuntime,
    type BootProgressOpts,
    type ServerBoot,
    type ServerBootOpts,
} from "../boot.ts";
import { requireRuntime, type ServerEnv } from "../http.ts";
import { createSetupService } from "../setup.ts";
import { clearEnvVars, type EnvVars } from "../../test_support/env_vars.ts";
import { errorBody } from "../../test_support/response_body.ts";
import { anyOf } from "../../test_support/matchers.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { fakeSetupOpts } from "../../test_support/setup.ts";
import { present } from "../../lib/present.ts";

const STARTED_AT = new Date("2026-10-02T08:00:00.000Z");

// The boot holder reads only the connection identity and the conversation model of the handle, thus a
// stand-in with those two fields is sound for these offline tests.
function fakeRuntime(model: string): BootedRuntime {
    return { conversation: { model }, connection: { provider: "anthropic", mode: "cliproxy" } };
}

/** How a test settles the boot: the runtime, or the boot error. */
type Outcome = { runtime: BootedRuntime } | { bootError: ServerBootError };

/** The ISO time of the test clock, `seconds` after the start of the server. */
function at(seconds: number): string {
    return new Date(STARTED_AT.getTime() + seconds * 1000).toISOString();
}

/** What the setup gate of {@link controlled} gives: the missing steps, a throw, or a wait that the test ends. */
type Gate = { missing: SetupStepId[] } | { throws: Error } | { held: Promise<SetupStepId[]> };

/**
 * Boot opts whose boot waits for the test to settle it, a log of the calls of each reaction, and a clock that the
 * test moves. `attempts` holds the callbacks that the holder gave to each attempt, in order. The setup gate passes
 * until a test sets `gate`, and `job` is the Postgres job that the gate shows.
 *
 * The holder reads the gate before it calls the boot, thus the boot of an attempt starts one microtask after `start`.
 * `settle` and `reject` keep an outcome that comes before the boot, and `untilBoot` waits for the call of the boot.
 */
type Controlled = {
    opts: ServerBootOpts<BootedRuntime>;
    attempts: BootProgressOpts[];
    /** The `startEngine` that the holder gave to each attempt, in order. */
    startRequests: boolean[];
    advance: (seconds: number) => void;
    settle: (outcome: Outcome) => void;
    reject: (cause: unknown) => void;
    /** Settles when the boot ran `count` times. */
    untilBoot: (count: number) => Promise<void>;
    boots: () => number;
    gateReads: () => number;
    gate: Gate;
    job: PostgresJob | null;
    readies: BootedRuntime[];
    settled: ServerBootState[];
};

function controlled(): Controlled {
    let boots = 0;
    let gateReads = 0;
    let clock = STARTED_AT.getTime();
    const attempts: BootProgressOpts[] = [];
    const startRequests: boolean[] = [];
    let pending: PromiseWithResolvers<Outcome> | null = null;
    let early: { outcome: Outcome } | { cause: unknown } | null = null;
    const bootWaiters: { count: number; resolve: () => void }[] = [];
    const readies: BootedRuntime[] = [];
    const settled: ServerBootState[] = [];
    const world: Controlled = {
        opts: {
            missingSetup: () => {
                gateReads += 1;
                const gate = world.gate;
                if ("throws" in gate) return Promise.reject(gate.throws);
                return "held" in gate ? gate.held : Promise.resolve([...gate.missing]);
            },
            postgresJob: () => world.job,
            boot: (progress, startEngine) => {
                boots += 1;
                attempts.push(progress);
                startRequests.push(startEngine);
                const deferred = Promise.withResolvers<Outcome>();
                if (early === null) pending = deferred;
                else if ("outcome" in early) deferred.resolve(early.outcome);
                else deferred.reject(early.cause);
                early = null;
                for (const waiter of bootWaiters.splice(0)) {
                    if (boots >= waiter.count) waiter.resolve();
                    else bootWaiters.push(waiter);
                }
                // `ok`/`err` stay in return position, where the must-use rule sees the Result consumed.
                return deferred.promise.then((outcome): Result<BootedRuntime, ServerBootError> =>
                    "runtime" in outcome ? ok(outcome.runtime) : err(outcome.bootError),
                );
            },
            now: () => new Date(clock),
            onReady: (runtime) => readies.push(runtime),
            onSettle: (state) => settled.push(state),
        },
        attempts,
        startRequests,
        advance: (seconds) => {
            clock += seconds * 1000;
        },
        settle: (outcome) => {
            if (pending === null) early = { outcome };
            else pending.resolve(outcome);
            pending = null;
        },
        reject: (cause) => {
            if (pending === null) early = { cause };
            else pending.reject(cause);
            pending = null;
        },
        untilBoot: (count) => {
            if (boots >= count) return Promise.resolve();
            const waiter = Promise.withResolvers<undefined>();
            bootWaiters.push({ count, resolve: () => waiter.resolve(undefined) });
            return waiter.promise;
        },
        boots: () => boots,
        gateReads: () => gateReads,
        gate: { missing: [] },
        job: null,
        readies,
        settled,
    };
    return world;
}

describe("createServerBoot", () => {
    test("is `starting` with no runtime before the boot settles", () => {
        const boot = createServerBoot(STARTED_AT, controlled().opts);
        const startingState: unknown = boot.state();
        expect(startingState).toEqual({
            version: anyOf(String),
            apiVersion: API_VERSION,
            startedAt: STARTED_AT.toISOString(),
            phase: "starting",
            boot: { attemptStartedAt: STARTED_AT.toISOString(), step: null, done: [] },
        });
        expect(boot.runtime()).toBeNull();
    });

    test("a successful boot is `ready` with the connection and the model, and runs the ready work one time", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const attempt = boot.start();
        const runtime = fakeRuntime("claude-test");
        c.settle({ runtime });
        await attempt;

        expect(boot.state()).toMatchObject({ phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "claude-test" } });
        expect(boot.runtime()).toBe(runtime);
        expect(c.readies).toEqual([runtime]);
        expect(c.settled.map((s) => s.phase)).toEqual(["ready"]);
    });

    test("a failed boot is `failed` with its error, and a new start boots again", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        const bootError: ServerBootError = { code: "postgres_unavailable", message: "start Postgres", detailLines: ["ECONNREFUSED"] };
        c.settle({ bootError });
        await first;
        expect(boot.state()).toMatchObject({ phase: "failed", bootError });
        expect(boot.runtime()).toBeNull();

        const second = boot.start();
        expect(boot.state().phase).toBe("starting");
        c.settle({ runtime: fakeRuntime("claude-retry") });
        await second;
        expect(boot.state().phase).toBe("ready");
        expect(c.boots()).toBe(2);
    });

    test("a start while a boot runs joins it, and a start after `ready` does nothing", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        const joined = boot.start();
        expect(joined).toBe(first);
        c.settle({ runtime: fakeRuntime("claude-test") });
        await first;

        await boot.start();
        expect(c.boots()).toBe(1);
        expect(c.readies).toHaveLength(1);
    });

    test("a boot that rejects past its Result is `failed`, never stuck in `starting`", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const attempt = boot.start();
        c.reject(new Error("the proxy gate threw"));
        await attempt;
        const state = boot.state();
        expect(state.phase).toBe("failed");
        if (state.phase === "failed") {
            expect(state.bootError.code).toBe("runtime_boot_failed");
            expect(state.bootError.message).toContain("the proxy gate threw");
        }
    });

    test("a boot that rejects with the text of an endpoint is `failed` with no escape sequence and no bidi mark", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const attempt = boot.start();
        c.reject(new Error("the endpoint answered \u001b[2Jgone\u202eevil"));
        await attempt;
        const state = boot.state();
        if (state.phase !== "failed") throw new Error(`expected the phase failed, got ${state.phase}`);
        expect(state.bootError.message).toContain("the endpoint answered [2Jgoneevil");
        for (const text of [state.bootError.message, ...state.bootError.detailLines]) {
            for (const invisible of ["\u001b", "\u202e"]) expect(text).not.toContain(invisible);
        }
    });

    test("a step moves to `done` with its start time and its end time when the next step starts", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        void boot.start();
        await c.untilBoot(1);
        const progress = present(c.attempts[0]);

        c.advance(1);
        progress.onStep("container_engine");
        expect(boot.state()).toMatchObject({
            phase: "starting",
            boot: { attemptStartedAt: at(0), step: { id: "container_engine", startedAt: at(1) }, done: [] },
        });

        c.advance(2);
        progress.onStep("images");
        expect(boot.state()).toMatchObject({
            boot: { step: { id: "images", startedAt: at(3) }, done: [{ id: "container_engine", startedAt: at(1), endedAt: at(3) }] },
        });

        c.advance(4);
        progress.onStep("containers");
        expect(boot.state()).toMatchObject({
            boot: {
                step: { id: "containers", startedAt: at(7) },
                done: [
                    { id: "container_engine", startedAt: at(1), endedAt: at(3) },
                    { id: "images", startedAt: at(3), endedAt: at(7) },
                ],
            },
        });
    });

    test("the progress shows only on the `images` step and goes with the step", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        void boot.start();
        await c.untilBoot(1);
        const progress = present(c.attempts[0]);

        progress.onPullProgress({ doneBytes: 1, totalBytes: 2 });
        progress.onStep("proxy");
        progress.onPullProgress({ doneBytes: 1, totalBytes: 2 });
        expect(boot.state()).toMatchObject({ boot: { step: { id: "proxy" } } });
        expect(boot.state()).not.toHaveProperty("boot.step.progress");

        progress.onStep("images");
        expect(boot.state()).not.toHaveProperty("boot.step.progress");
        progress.onPullProgress({ doneBytes: 40, totalBytes: 120 });
        expect(boot.state()).toMatchObject({ boot: { step: { id: "images", progress: { doneBytes: 40, totalBytes: 120 } } } });

        progress.onStep("containers");
        expect(boot.state()).not.toHaveProperty("boot.step.progress");
        expect(boot.state()).toMatchObject({ boot: { done: [{ id: "proxy" }, { id: "images" }] } });
    });

    test("the step `container_engine` shows the app that starts, and the app goes with the step", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        void boot.start({ startEngine: true });
        await c.untilBoot(1);
        const progress = present(c.attempts[0]);

        progress.onEngineStart("docker_desktop");
        expect(boot.state()).toMatchObject({ boot: { step: null } });

        progress.onStep("container_engine");
        expect(boot.state()).not.toHaveProperty("boot.step.app");
        progress.onEngineStart("docker_desktop");
        expect(boot.state()).toMatchObject({ boot: { step: { id: "container_engine", app: "docker_desktop" } } });

        progress.onStep("proxy");
        progress.onEngineStart("podman_machine");
        expect(boot.state()).not.toHaveProperty("boot.step.app");
        expect(boot.state()).toMatchObject({ boot: { step: { id: "proxy" }, done: [{ id: "container_engine" }] } });
    });

    test("a start request reaches the boot of its attempt, and a start with no request does not start the engine", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        c.settle({ bootError: { code: "infra_unready", message: "start Postgres", detailLines: [] } });
        await first;

        const second = boot.start({ startEngine: true });
        c.settle({ bootError: { code: "infra_unready", message: "start Postgres", detailLines: [] } });
        await second;

        const third = boot.start({});
        c.settle({ runtime: fakeRuntime("claude-test") });
        await third;

        expect(c.startRequests).toEqual([false, true, false]);
    });

    test("a start request while an attempt runs joins it, and the attempt does not start the engine", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        const joined = boot.start({ startEngine: true });
        expect(joined).toBe(first);
        c.settle({ runtime: fakeRuntime("claude-test") });
        await first;

        expect(c.startRequests).toEqual([false]);
    });

    test("a boot error gives the times of the attempt and the step that ran", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const attempt = boot.start();
        await c.untilBoot(1);
        const progress = present(c.attempts[0]);
        c.advance(1);
        progress.onStep("containers");
        c.advance(5);
        const bootError: ServerBootError = { code: "infra_unready", message: "start Postgres", detailLines: [] };
        c.settle({ bootError });
        await attempt;

        expect(boot.state()).toMatchObject({ phase: "failed", bootError, attemptStartedAt: at(0), failedAt: at(6), failedStep: "containers" });
        expect(c.settled.at(-1)).toMatchObject({ phase: "failed", failedStep: "containers" });
    });

    test("a boot that throws gives the same failed fields", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const attempt = boot.start();
        await c.untilBoot(1);
        c.advance(1);
        present(c.attempts[0]).onStep("embedder");
        c.advance(2);
        c.reject(new Error("the embedder gate threw"));
        await attempt;

        expect(boot.state()).toMatchObject({ phase: "failed", attemptStartedAt: at(0), failedAt: at(3), failedStep: "embedder" });
    });

    test("a fault before the first step has `failedStep` null", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const attempt = boot.start();
        c.settle({ bootError: { code: "model_connection_invalid", message: "the model connection is not valid", detailLines: [] } });
        await attempt;

        expect(boot.state()).toMatchObject({ phase: "failed", failedStep: null });
    });

    test("a new attempt starts with an empty `done` list and a new start time", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        await c.untilBoot(1);
        present(c.attempts[0]).onStep("container_engine");
        present(c.attempts[0]).onStep("images");
        c.settle({ bootError: { code: "infra_unready", message: "pull", detailLines: [] } });
        await first;

        c.advance(30);
        void boot.start();

        expect(boot.state()).toMatchObject({ phase: "starting", boot: { attemptStartedAt: at(30), step: null, done: [] } });
    });

    test("a callback that runs after its attempt settled changes nothing", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        await c.untilBoot(1);
        present(c.attempts[0]).onStep("images");
        c.settle({ bootError: { code: "infra_unready", message: "pull", detailLines: [] } });
        await first;
        const failed = boot.state();

        present(c.attempts[0]).onStep("containers");
        present(c.attempts[0]).onPullProgress({ doneBytes: 9, totalBytes: 9 });
        expect(boot.state()).toEqual(failed);

        // A late call of the old attempt does not touch the next attempt either.
        void boot.start();
        present(c.attempts[0]).onStep("runtime");
        expect(boot.state()).toMatchObject({ phase: "starting", boot: { step: null, done: [] } });
    });
});

describe("the setup gate of each boot attempt", () => {
    const FAILED_JOB: PostgresJob = {
        state: "failed",
        startedAt: at(1),
        failedAt: at(4),
        failedStep: "containers",
        message: "the containers did not start",
        reason: null,
        done: [{ id: "settings", startedAt: at(1), endedAt: at(2) }],
    };

    test("a missing step ends the attempt in `setup_required` with the steps and the Postgres job, and runs no boot step", async () => {
        const c = controlled();
        c.gate = { missing: ["engine", "postgres", "connection"] };
        c.job = FAILED_JOB;
        const boot = createServerBoot(STARTED_AT, c.opts);

        await boot.start();

        const setupState: unknown = boot.state();
        expect(setupState).toEqual({
            version: anyOf(String),
            apiVersion: API_VERSION,
            startedAt: STARTED_AT.toISOString(),
            phase: "setup_required",
            missing: ["engine", "postgres", "connection"],
            postgresJob: FAILED_JOB,
        });
        expect(c.boots()).toBe(0);
        expect(boot.runtime()).toBeNull();
        expect(c.readies).toEqual([]);
        expect(c.settled.map((s) => s.phase)).toEqual(["setup_required"]);
    });

    test("the attempt is `starting` with no step while the gate reads", async () => {
        const c = controlled();
        const held = Promise.withResolvers<SetupStepId[]>();
        c.gate = { held: held.promise };
        const boot = createServerBoot(STARTED_AT, c.opts);
        c.advance(2);

        const attempt = boot.start();
        expect(boot.state()).toMatchObject({ phase: "starting", boot: { attemptStartedAt: at(2), step: null, done: [] } });

        held.resolve(["postgres"]);
        await attempt;
        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres"] });
    });

    test("`setup_required` shows the Postgres job of each read, with no new attempt", async () => {
        const c = controlled();
        c.gate = { missing: ["postgres"] };
        const boot = createServerBoot(STARTED_AT, c.opts);
        await boot.start();
        expect(boot.state()).toMatchObject({ phase: "setup_required", postgresJob: null });

        const running: PostgresJob = { state: "running", startedAt: at(5), step: { id: "images", startedAt: at(6) }, done: [] };
        c.job = running;

        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres"], postgresJob: running });
        expect(c.gateReads()).toBe(1);
    });

    test("a start from `setup_required` runs a new attempt that boots when the gate passes", async () => {
        const c = controlled();
        c.gate = { missing: ["connection"] };
        const boot = createServerBoot(STARTED_AT, c.opts);
        await boot.start();
        expect(boot.state().phase).toBe("setup_required");

        c.gate = { missing: [] };
        c.advance(10);
        const again = boot.start();
        expect(boot.state()).toMatchObject({ phase: "starting", boot: { attemptStartedAt: at(10), step: null, done: [] } });
        c.settle({ runtime: fakeRuntime("claude-after-setup") });
        await again;

        expect(boot.state()).toMatchObject({ phase: "ready", connection: { model: "claude-after-setup" } });
        expect(c.gateReads()).toBe(2);
        expect(c.boots()).toBe(1);
        expect(c.settled.map((s) => s.phase)).toEqual(["setup_required", "ready"]);
    });

    test("a start from `failed` reads the gate again, and a step that went missing ends in `setup_required`", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        c.settle({ bootError: { code: "infra_unready", message: "start the containers", detailLines: [] } });
        await first;
        expect(boot.state().phase).toBe("failed");

        c.gate = { missing: ["postgres"] };
        c.job = FAILED_JOB;
        await boot.start();

        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres"], postgresJob: FAILED_JOB });
        expect(c.boots()).toBe(1);
    });

    test("a start after `ready` reads no gate and starts no attempt", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const first = boot.start();
        c.settle({ runtime: fakeRuntime("claude-test") });
        await first;

        c.gate = { missing: ["engine"] };
        await boot.start();

        expect(boot.state().phase).toBe("ready");
        expect(c.gateReads()).toBe(1);
        expect(c.boots()).toBe(1);
        expect(c.settled.map((s) => s.phase)).toEqual(["ready"]);
    });

    test("a start while the gate reads joins the attempt, and reads the gate one time", async () => {
        const c = controlled();
        const held = Promise.withResolvers<SetupStepId[]>();
        c.gate = { held: held.promise };
        const boot = createServerBoot(STARTED_AT, c.opts);

        const first = boot.start();
        const joined = boot.start();
        expect(joined).toBe(first);
        held.resolve(["engine"]);
        await first;

        expect(c.gateReads()).toBe(1);
        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["engine"] });
    });

    test("a gate that throws ends the attempt in `failed` with the code `runtime_boot_failed`, and runs no boot step", async () => {
        const c = controlled();
        c.gate = { throws: new Error("the compose file stat threw") };
        const boot = createServerBoot(STARTED_AT, c.opts);
        c.advance(3);

        await boot.start();

        const state = boot.state();
        expect(state).toMatchObject({ phase: "failed", attemptStartedAt: at(3), failedAt: at(3), failedStep: null });
        if (state.phase !== "failed") return;
        expect(state.bootError.code).toBe("runtime_boot_failed");
        expect(state.bootError.message).toContain("the compose file stat threw");
        expect(c.boots()).toBe(0);
        expect(c.settled.map((s) => s.phase)).toEqual(["failed"]);
    });
});

/** The state of a fake engine, and the effects that start it. `onStart` runs in the start command. */
type FakeEngine = { running: boolean; starts: number; onStart: () => void; readonly startOpts: EngineStartOpts };

/** The start request of Inflexa Pro. */
const START_ENGINE = { startEngine: true } as const;

describe("the production boot", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    /**
     * A Docker Desktop on macOS (or on `platform`) that runs or not. Its start command (`open`) exits with `startExit`, and a start
     * that exits 0 makes the engine answer, unless `answers` is false. The start command takes 3 s of the clock. The production
     * boot starts the engine through these effects.
     */
    function fakeDockerDesktop(opts: {
        running: boolean;
        startExit: number;
        answers?: boolean;
        platform?: NodeJS.Platform;
        fault?: EngineFault;
        selected?: ContainerRuntime | null;
        limitMs?: number;
        startStderr?: string;
        probeMessage?: string;
    }): FakeEngine {
        let clock = 0;
        const engine: FakeEngine = {
            running: opts.running,
            starts: 0,
            onStart: () => undefined,
            startOpts: {
                platform: opts.platform ?? "darwin",
                vars: { dockerHost: undefined, containerHost: undefined, containerConnection: undefined },
                homeDir: "/Users/u",
                exists: () => true,
                run: (cmd) => {
                    if (cmd[1] === "context") return Promise.resolve({ code: 0, stdout: "unix:///Users/u/.docker/run/docker.sock\n", stderr: "" });
                    if (cmd[0] === "/usr/bin/plutil") return Promise.resolve({ code: 0, stdout: "4.48.0\n", stderr: "" });
                    engine.starts += 1;
                    engine.onStart();
                    clock += 3_000;
                    if (opts.startExit !== 0)
                        return Promise.resolve({
                            code: opts.startExit,
                            stdout: "",
                            stderr: opts.startStderr ?? "LSOpenURLsWithRole() failed with error -600 for the file /Applications/Docker.app.",
                        });
                    engine.running = opts.answers ?? true;
                    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
                },
                probe: () => {
                    if (engine.running) return Promise.resolve(ok(undefined));
                    const fault = opts.fault ?? "not_running";
                    return Promise.resolve(err(new EngineNotReadyError(opts.probeMessage ?? HINTS[fault], fault)));
                },
                pause: () => Promise.sleep(1),
                now: () => clock,
                limitMs: opts.limitMs ?? 5_000,
            },
        };
        const realReady = container.readyEngine;
        spies.push(
            spyOn(configModule, "selectedRuntime").mockImplementation(() => (opts.selected === undefined ? container.runtimes.docker : opts.selected)),
            spyOn(container, "readyEngine").mockImplementation((rt, request) => realReady(rt, request, engine.startOpts)),
        );
        return engine;
    }

    /** Stub the steps after the engine: the proxy gate passes, and the harness boot fails before a runtime exists. */
    function stubAfterEngine(calls: string[], given: Array<Parameters<typeof setup.ensureProxyReady>>): void {
        // Taken before the spy, so the stub can call through and the config stays the real, valid one.
        const realConnection = harnessConfig.resolveModelConnection;
        const realConfig = harnessConfig.resolveHarnessConfig;
        spies.push(
            spyOn(harnessConfig, "resolveModelConnection").mockImplementation(() => ({ ...realConnection(), mode: "cliproxy", configError: undefined })),
            spyOn(setup, "ensureProxyReady").mockImplementation((...args) => {
                calls.push("ensureProxyReady");
                given.push(args);
                return Promise.resolve(ok(undefined));
            }),
            spyOn(harnessConfig, "resolveHarnessConfig").mockImplementation(() => {
                calls.push("resolveHarnessConfig");
                return realConfig();
            }),
            spyOn(harnessRuntime, "bootHarnessRuntime").mockImplementation(() => {
                calls.push("bootHarnessRuntime");
                return Promise.resolve(err({ type: "harness_config_invalid", issues: "stub: stop the boot before a runtime exists" }));
            }),
        );
    }

    const bootWithNoReader: ServerBootOpts["boot"] = (progress, startEngine) =>
        bootServerRuntime(() => Promise.resolve(err({ type: "unavailable", message: "A test has no reader." })), progress, startEngine);

    /** The production boot behind the holder, with a setup gate that gives `missing`. */
    function productionBoot(missing: () => Promise<SetupStepId[]>): ServerBoot {
        return createServerBoot(STARTED_AT, { ...DEFAULT_SERVER_BOOT_OPTS, boot: bootWithNoReader, missingSetup: missing, postgresJob: () => null });
    }

    const complete = (): Promise<SetupStepId[]> => Promise.resolve([]);

    test("gives the engine and its callbacks to the proxy gate, and starts the `runtime` step after the gate and before the harness config", async () => {
        fakeDockerDesktop({ running: true, startExit: 0 });
        const calls: string[] = [];
        const given: Array<Parameters<typeof setup.ensureProxyReady>> = [];
        stubAfterEngine(calls, given);
        const progress: BootProgressOpts = {
            onStep: (id) => calls.push(`step:${id}`),
            onPullProgress: () => undefined,
            onEngineStart: () => undefined,
        };

        const result = await bootWithNoReader(progress, false);

        expect(result.isErr()).toBe(true);
        const [rt, mode, opts] = present(given[0]);
        expect(rt).toBe(container.runtimes.docker);
        expect(mode).toBe("cliproxy");
        expect(opts?.onStep).toBe(progress.onStep);
        expect(opts?.onPullProgress).toBe(progress.onPullProgress);
        expect(opts?.interactiveLogin).toBe(false);
        expect(calls).toEqual(["step:container_engine", "ensureProxyReady", "step:runtime", "resolveHarnessConfig", "bootHarnessRuntime"]);
    });

    test("a setup that is not complete, with the engine stopped and a start request: `setup_required`, and the engine does not start", async () => {
        const engine = fakeDockerDesktop({ running: false, startExit: 0 });
        stubAfterEngine([], []);
        const boot = productionBoot(() => Promise.resolve(["postgres"]));

        await boot.start(START_ENGINE);

        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres"] });
        expect(engine).toMatchObject({ running: false, starts: 0 });
    });

    test("a Postgres job that did not finish, with the engine stopped and a start request: `setup_required` at the next start of the server, and the engine does not start (scenario: A Postgres job that did not finish starts no engine)", async () => {
        assertTestSandbox(env.composeFilePath);
        mkdirSync(dirname(env.composeFilePath), { recursive: true });
        writeFileSync(env.composeFilePath, `name: ${env.stackName}\nservices: {}\n`);
        mkdirSync(env.postgresPendingDir, { recursive: true });
        writeFileSync(join(env.postgresPendingDir, randomUUIDv7()), "");
        try {
            const engine = fakeDockerDesktop({ running: false, startExit: 0 });
            stubAfterEngine([], []);
            const gate = createSetupService(fakeSetupOpts({ postgresFinished: setup.postgresSetupFinished }));
            const boot = productionBoot(() => gate.missing());

            await boot.start(START_ENGINE);

            expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres"] });
            expect(engine).toMatchObject({ running: false, starts: 0 });
        } finally {
            rmSync(env.composeFilePath, { force: true });
            rmSync(env.postgresPendingDir, { force: true, recursive: true });
        }
    });

    test("a complete setup, with the engine stopped, and the start request of Inflexa Pro: the boot starts the selected engine, the step shows the app, and the boot continues to the proxy gate", async () => {
        const engine = fakeDockerDesktop({ running: false, startExit: 0 });
        const calls: string[] = [];
        stubAfterEngine(calls, []);
        const boot = productionBoot(complete);
        const atStart: ServerBootState[] = [];
        engine.onStart = () => atStart.push(boot.state());

        await boot.start(START_ENGINE);

        expect(atStart).toHaveLength(1);
        expect(present(atStart[0])).toMatchObject({ phase: "starting", boot: { step: { id: "container_engine", app: "docker_desktop" } } });
        expect(engine).toMatchObject({ running: true, starts: 1 });
        expect(calls).toEqual(["ensureProxyReady", "resolveHarnessConfig", "bootHarnessRuntime"]);
        expect(boot.state()).toMatchObject({ phase: "failed", bootError: { code: "harness_config_invalid" }, failedStep: "runtime" });
    });

    test("a complete setup, with the engine stopped, and no start request (the TUI or a command): `failed` with `engine_not_running`, the app, and the terminal hint, and the engine does not start", async () => {
        const engine = fakeDockerDesktop({ running: false, startExit: 0 });
        const calls: string[] = [];
        stubAfterEngine(calls, []);
        const boot = productionBoot(complete);

        await boot.start();

        expect(boot.state()).toMatchObject({
            phase: "failed",
            failedStep: "container_engine",
            bootError: {
                code: "engine_not_running",
                engine: "docker",
                app: "docker_desktop",
                version: "4.48.0",
                waitedMs: null,
                message: `${HINTS.not_running}\n  To switch container runtimes, run \`inflexa setup\`.`,
                detailLines: [],
            },
        });
        expect(engine).toMatchObject({ running: false, starts: 0 });
        expect(calls).toEqual([]);
    });

    test("a start that fails: `failed` at the step `container_engine`, with the code `engine_start_failed`, the engine, the app, its version, and the wait", async () => {
        const engine = fakeDockerDesktop({ running: false, startExit: 1 });
        const calls: string[] = [];
        stubAfterEngine(calls, []);
        const boot = productionBoot(complete);

        await boot.start(START_ENGINE);

        expect(boot.state()).toMatchObject({
            phase: "failed",
            failedStep: "container_engine",
            bootError: {
                code: "engine_start_failed",
                engine: "docker",
                app: "docker_desktop",
                version: "4.48.0",
                waitedMs: 3_000,
                message:
                    "Could not start Docker: `/usr/bin/open -g /Applications/Docker.app` exited with 1.\n  LSOpenURLsWithRole() failed with error -600 for the file /Applications/Docker.app.",
            },
        });
        expect(engine).toMatchObject({ running: false, starts: 1 });
        expect(calls).toEqual([]);
    });

    test("a started engine that does not answer in time: `failed` with the code `engine_start_timeout` and the limit as the wait", async () => {
        const engine = fakeDockerDesktop({ running: false, startExit: 0, answers: false, limitMs: 50 });
        const calls: string[] = [];
        stubAfterEngine(calls, []);
        const boot = productionBoot(complete);

        await boot.start(START_ENGINE);

        expect(boot.state()).toMatchObject({
            phase: "failed",
            failedStep: "container_engine",
            bootError: {
                code: "engine_start_timeout",
                engine: "docker",
                app: "docker_desktop",
                waitedMs: 50,
                message: "Docker did not answer within 0.05 s of its start.\n  Start Docker and try again.",
            },
        });
        expect(engine.starts).toBe(1);
        expect(calls).toEqual([]);
    });

    test("an engine that runs: the boot starts nothing and continues to the proxy gate", async () => {
        const engine = fakeDockerDesktop({ running: true, startExit: 0 });
        const calls: string[] = [];
        stubAfterEngine(calls, []);
        const boot = productionBoot(complete);

        await boot.start(START_ENGINE);

        expect(engine).toMatchObject({ running: true, starts: 0 });
        expect(calls).toEqual(["ensureProxyReady", "resolveHarnessConfig", "bootHarnessRuntime"]);
    });

    const HINTS: Record<EngineFault, string> = {
        not_installed: container.runtimes.docker.notFoundHint,
        denied: container.runtimes.docker.deniedHint,
        not_running: container.runtimes.docker.notReadyHint,
    };

    test.each([
        ["not_installed", "darwin", "engine_not_found"],
        ["denied", "darwin", "engine_denied"],
        ["not_running", "linux", "engine_not_running"],
    ] as const)(
        "an engine with the fault `%s` on %s that a start request does not start: `failed` with the code `%s`, the engine, no app, and the remedy",
        async (fault, platform, code) => {
            const engine = fakeDockerDesktop({ running: false, startExit: 0, platform, fault });
            const calls: string[] = [];
            stubAfterEngine(calls, []);
            const boot = productionBoot(complete);

            await boot.start(START_ENGINE);

            expect(boot.state()).toMatchObject({
                phase: "failed",
                failedStep: "container_engine",
                bootError: {
                    code,
                    engine: "docker",
                    app: null,
                    version: null,
                    waitedMs: null,
                    message: `${HINTS[fault]}\n  To switch container runtimes, run \`inflexa setup\`.`,
                    detailLines: [],
                },
            });
            expect(engine.starts).toBe(0);
            expect(calls).toEqual([]);
        },
    );

    test("a selection that is gone at the step: `failed` with the code `infra_unready` and no engine, and nothing starts", async () => {
        const engine = fakeDockerDesktop({ running: false, startExit: 0, selected: null });
        const calls: string[] = [];
        stubAfterEngine(calls, []);
        const boot = productionBoot(complete);

        await boot.start(START_ENGINE);

        const state = boot.state();
        expect(state).toMatchObject({ phase: "failed", failedStep: "container_engine", bootError: { code: "infra_unready" } });
        if (state.phase !== "failed") return;
        expect(state.bootError).not.toHaveProperty("engine");
        expect(engine.starts).toBe(0);
        expect(calls).toEqual([]);
    });

    /** The 503 message of a route behind `requireRuntime`, and the boot error of the state, after a production boot that fails at the gate that the test gives. */
    async function failedBoot(
        failure: { engineStderr: string } | { engineProbe: string } | { proxy: setup.ProxyError } | { harness: harnessRuntime.HarnessBootError },
    ): Promise<{ message: string; bootError: ServerBootError }> {
        // A spy of the previous call would be the "real" function of this one, and its stub calls itself.
        for (const spy of spies.splice(0)) spy.mockRestore();
        // A start request does not start an engine on Linux, thus the probe fault ends the boot.
        if ("engineStderr" in failure) fakeDockerDesktop({ running: false, startExit: 1, startStderr: failure.engineStderr });
        else if ("engineProbe" in failure) fakeDockerDesktop({ running: false, startExit: 0, platform: "linux", probeMessage: failure.engineProbe });
        else fakeDockerDesktop({ running: true, startExit: 0 });
        const realConnection = harnessConfig.resolveModelConnection;
        const realConfig = harnessConfig.resolveHarnessConfig;
        spies.push(
            spyOn(harnessConfig, "resolveModelConnection").mockImplementation(() => ({ ...realConnection(), mode: "cliproxy", configError: undefined })),
            spyOn(setup, "ensureProxyReady").mockImplementation(() => Promise.resolve("proxy" in failure ? err(failure.proxy) : ok(undefined))),
            spyOn(harnessConfig, "resolveHarnessConfig").mockImplementation(() => realConfig()),
            spyOn(harnessRuntime, "bootHarnessRuntime").mockImplementation(() =>
                Promise.resolve(err("harness" in failure ? failure.harness : { type: "harness_config_invalid", issues: "stub: the proxy gate failed first" })),
            ),
        );
        const boot = productionBoot(complete);
        await boot.start(START_ENGINE);
        const app = new Hono<ServerEnv>();
        app.get("/needs", requireRuntime(boot), (c) => c.json({}));
        const { message } = await errorBody(app.request("/needs"));
        const state = boot.state();
        if (state.phase !== "failed") throw new Error(`expected the phase failed, got ${state.phase}`);
        return { message, bootError: state.bootError };
    }

    // Scenario: A failed boot that quotes an endpoint answer. The harness appends the body of an endpoint answer to a
    // provider error, and the 503 body, the state answer, and the server log carry the boot error to a terminal.
    test("a boot error that quotes an endpoint answer reaches the 503 of `requireRuntime` with no escape sequence and no bidi mark", async () => {
        const probe = await failedBoot({ harness: { type: "embedding_probe_failed", detail: "HTTP 500 — response body: \u001b[2Jgone\u202eevil" } });
        expect(probe.message).toContain("response body: [2Jgoneevil");
        expect(probe.message).toContain("— profiling would otherwise fail");
        expect(probe.message.split("\n").length).toBeGreaterThan(2);

        const cause = await failedBoot({
            harness: { type: "embedding_unresolved", cause: { type: "api_key_missing", message: "key\u001b]8;;x\u0007 \u202emissing" } },
        });
        const proxy = await failedBoot({ proxy: new setup.ProxyError("The proxy answered: \u009b2J\u202eevil") });
        expect(proxy.message).toContain("The proxy answered: 2Jevil");
        const engine = await failedBoot({ engineStderr: "LSOpenURLsWithRole() failed\u001b[2J\nwith \u202eerror -600" });
        expect(engine.bootError).toMatchObject({ code: "engine_start_failed", engine: "docker", app: "docker_desktop" });
        expect(engine.message).toContain("exited with 1.\n  LSOpenURLsWithRole() failed[2J\n  with error -600");
        const engineProbe = await failedBoot({ engineProbe: "Cannot connect to the Docker daemon\u001b[2J at \u202eunix:///var/run/docker.sock" });
        expect(engineProbe.bootError).toMatchObject({ code: "engine_not_running", engine: "docker", app: null });
        expect(engineProbe.message).toContain("Cannot connect to the Docker daemon[2J at unix:///var/run/docker.sock");

        for (const failed of [probe, cause, proxy, engine, engineProbe]) {
            for (const text of [failed.message, failed.bootError.message, ...failed.bootError.detailLines]) {
                for (const invisible of ["\u001b", "\u009b", "\u0007", "\u202e"]) expect(text).not.toContain(invisible);
            }
        }
        expect(cause.bootError.detailLines.join("\n")).toContain("missing");
    });

    test("an environment key that a request header cannot carry fails the boot with the code `model_api_key_unusable`, the 503 names the variable, and no text of the key", async () => {
        // oxlint-disable-next-line no-restricted-properties -- resolveModelApiKey reads the live environment at call time, and the frozen `env` holds no key.
        const live: EnvVars = process.env;
        onTestFinished(clearEnvVars(live, ["INFLEXA_MODEL_API_KEY", "OPENAI_API_KEY"]));
        live["OPENAI_API_KEY"] = "sk-live 4711secret";
        const direct = { mode: "direct", provider: "openai", baseURL: "https://models.example.com/v1", protocol: "openai", agents: {} } as const;
        const credential = await harnessRuntime.resolveChatCredential(direct, {
            readKey: () => Promise.resolve(ok("proxy-key")),
            readModelApiKey: resolveModelApiKey,
            readStoredModelKey: () => Promise.resolve(undefined),
        });

        const unusable = await failedBoot({ harness: credential._unsafeUnwrapErr() });

        expect(unusable.bootError.code).toBe("model_api_key_unusable");
        expect(unusable.message).toContain("the key in OPENAI_API_KEY holds a space");
        for (const text of [unusable.message, unusable.bootError.message, ...unusable.bootError.detailLines]) {
            for (const part of ["sk-live", "4711secret"]) expect(text).not.toContain(part);
        }
    });
});
