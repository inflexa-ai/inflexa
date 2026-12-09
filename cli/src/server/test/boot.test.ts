import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { err, ok, type Result } from "neverthrow";

import { API_VERSION, type ServerBootError, type ServerBootState } from "../../api/server.ts";
import type { PostgresJob, SetupStepId } from "../../api/setup.ts";
import * as harnessConfig from "../../modules/harness/config.ts";
import * as harnessRuntime from "../../modules/harness/runtime.ts";
import * as setup from "../../modules/infra/setup.ts";
import { createServerBoot, DEFAULT_SERVER_BOOT_OPTS, type BootedRuntime, type BootProgressOpts, type ServerBootOpts } from "../boot.ts";
import { anyOf } from "../../test_support/matchers.ts";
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
            boot: (progress) => {
                boots += 1;
                attempts.push(progress);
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
        const bootError: ServerBootError = { reason: "postgres_unavailable", message: "start Postgres", detailLines: ["ECONNREFUSED"] };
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
            expect(state.bootError.reason).toBe("runtime_boot_failed");
            expect(state.bootError.message).toContain("the proxy gate threw");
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

    test("a boot error gives the times of the attempt and the step that ran", async () => {
        const c = controlled();
        const boot = createServerBoot(STARTED_AT, c.opts);
        const attempt = boot.start();
        await c.untilBoot(1);
        const progress = present(c.attempts[0]);
        c.advance(1);
        progress.onStep("containers");
        c.advance(5);
        const bootError: ServerBootError = { reason: "infra_unready", message: "start Postgres", detailLines: [] };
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
        c.settle({ bootError: { reason: "model_connection_invalid", message: "the model connection is not valid", detailLines: [] } });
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
        c.settle({ bootError: { reason: "infra_unready", message: "pull", detailLines: [] } });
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
        c.settle({ bootError: { reason: "infra_unready", message: "pull", detailLines: [] } });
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
        c.settle({ bootError: { reason: "infra_unready", message: "start the containers", detailLines: [] } });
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

    test("a gate that throws ends the attempt in `failed` with the reason `runtime_boot_failed`, and runs no boot step", async () => {
        const c = controlled();
        c.gate = { throws: new Error("the compose file stat threw") };
        const boot = createServerBoot(STARTED_AT, c.opts);
        c.advance(3);

        await boot.start();

        const state = boot.state();
        expect(state).toMatchObject({ phase: "failed", attemptStartedAt: at(3), failedAt: at(3), failedStep: null });
        if (state.phase !== "failed") return;
        expect(state.bootError.reason).toBe("runtime_boot_failed");
        expect(state.bootError.message).toContain("the compose file stat threw");
        expect(c.boots()).toBe(0);
        expect(c.settled.map((s) => s.phase)).toEqual(["failed"]);
    });
});

describe("the production boot", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    test("gives its callbacks to the proxy gate, and starts the `runtime` step after the gate and before the harness config", async () => {
        const calls: string[] = [];
        const given: Array<Parameters<typeof setup.ensureProxyReady>[1]> = [];
        // Taken before the spy, so the stub can call through and the config stays the real, valid one.
        const realConnection = harnessConfig.resolveModelConnection;
        const realConfig = harnessConfig.resolveHarnessConfig;
        spies.push(
            spyOn(harnessConfig, "resolveModelConnection").mockImplementation(() => ({ ...realConnection(), mode: "cliproxy", configError: undefined })),
            spyOn(setup, "ensureProxyReady").mockImplementation((_mode, opts) => {
                calls.push("ensureProxyReady");
                given.push(opts);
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
        const progress: BootProgressOpts = {
            onStep: (id) => calls.push(`step:${id}`),
            onPullProgress: () => undefined,
        };

        const result = await DEFAULT_SERVER_BOOT_OPTS.boot(progress);

        expect(result.isErr()).toBe(true);
        expect(given[0]?.onStep).toBe(progress.onStep);
        expect(given[0]?.onPullProgress).toBe(progress.onPullProgress);
        expect(given[0]?.interactiveLogin).toBe(false);
        expect(calls).toEqual(["ensureProxyReady", "step:runtime", "resolveHarnessConfig", "bootHarnessRuntime"]);
    });
});
