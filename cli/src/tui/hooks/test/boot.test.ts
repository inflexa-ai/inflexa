import { afterEach, describe, expect, test } from "bun:test";
import { err, errAsync, ok, okAsync, type ResultAsync } from "neverthrow";
import { createRoot } from "solid-js";

import type { AgentList, AgentSelection } from "../../../api/machine.ts";
import { API_VERSION, type BootProgress, type ServerDiscovery, type ServerState } from "../../../api/server.ts";
import type { PostgresJob, PostgresStepId, SetupStepId } from "../../../api/setup.ts";
import { describeClientError, type ClientError } from "../../../client/api.ts";
import { describeServerError } from "../../../client/server.ts";
import { env } from "../../../lib/env.ts";
import {
    bootState,
    agentModels,
    checkServer,
    recoverServerBoot,
    refreshAgentModels,
    watchServerBoot,
    watchAgentModels,
    runSetupStep,
    offerSetupAgain,
    __resetBootForTest,
    __setBootStateForTest,
    type BootRecoveryOpts,
    type BootState,
    type ServerCheckOpts,
    type SetupStepOpts,
} from "../boot.ts";
import { __resetNoticesForTest, currentNotice } from "../notice.ts";
import { setChatStatus } from "../status.ts";
import { watchBootRecovery, watchSetupOffer } from "../../app.tsx";
import { dialogClear, dialogIsOpen, dialogPush } from "../../components/dialog/dialog_host.tsx";
import { present } from "../../../lib/present.ts";

afterEach(() => __resetBootForTest());

const identity = { version: "0.0.0-test", apiVersion: API_VERSION, startedAt: "2026-10-02T00:00:00.000Z", stopping: null } as const;
const noBoot: BootProgress = { attemptStartedAt: identity.startedAt, step: null, done: [] };
const failedAt = { attemptStartedAt: identity.startedAt, failedAt: identity.startedAt, failedStep: null } as const;
const starting: ServerState = { ...identity, phase: "starting", boot: noBoot, setupBusy: false };
const ready = (model: string): ServerState => ({ ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model } });

/** The discovery file of the server that the scripted reads answer for. */
const DISCOVERY: ServerDiscovery = {
    pid: 4242,
    port: 8436,
    token: "t".repeat(64),
    version: "0.0.0-test",
    apiVersion: API_VERSION,
    startedAt: "2026-10-02T00:00:00.000Z",
    channel: "development",
    machine: null,
    host: null,
    processStart: null,
    install: null,
};

/** Watch opts that answer each read with the next of `answers` (the last one repeats), and count the reads and the sleeps. */
function scripted(answers: (() => ResultAsync<ServerState, ClientError>)[]): { opts: ServerCheckOpts; reads: () => number; sleeps: () => number } {
    let reads = 0;
    let sleeps = 0;
    return {
        opts: {
            readState: () => present(answers[Math.min(reads++, answers.length - 1)])(),
            sleep: () => {
                sleeps += 1;
                return Promise.resolve();
            },
            pollMs: 1,
            readDiscovery: () => DISCOVERY,
        },
        reads: () => reads,
        sleeps: () => sleeps,
    };
}

/**
 * Recovery opts over a scripted watch, with a log of the sign-in, the boot request, the server
 * start, and each read, in order. `requestBoot` and `startServer` default to their success
 * answers — a boot that takes (`starting`) and a start that completes — so a test logs the
 * steps it does not steer.
 */
function loggedRecoveryOpts(
    answers: (() => ResultAsync<ServerState, ClientError>)[],
    steered: { requestBoot?: BootRecoveryOpts["requestBoot"]; startServer?: BootRecoveryOpts["startServer"] } = {},
) {
    const calls: string[] = [];
    const watch = scripted(answers);
    const opts: BootRecoveryOpts = {
        ...watch.opts,
        readState: () => {
            calls.push("read");
            return watch.opts.readState();
        },
        signIn: () => {
            calls.push("sign-in");
            return Promise.resolve();
        },
        requestBoot: () => {
            calls.push("boot");
            return steered.requestBoot === undefined ? okAsync(starting) : steered.requestBoot();
        },
        startServer: () => {
            calls.push("start");
            return steered.startServer === undefined ? Promise.resolve(ok(undefined)) : steered.startServer();
        },
    };
    return { opts, calls };
}

describe("boot store transitions", () => {
    test("starts idle", () => {
        expect(bootState().phase).toBe("idle");
    });

    test("booting is published synchronously, then a ready server settles the store with its model and connection", async () => {
        const pending = watchServerBoot(scripted([() => okAsync(ready("claude-test"))]).opts);
        // watchServerBoot sets `booting` before its first await, so the transition is observable without
        // awaiting the read — this is what the status bar / animation mount on.
        expect(bootState().phase).toBe("booting");

        await pending;
        expect(bootState()).toEqual({ phase: "ready", model: "claude-test", connection: { provider: "anthropic", mode: "cliproxy" } });
    });

    test("a starting server is read again after each sleep, until it is ready", async () => {
        const script = scripted([() => okAsync(starting), () => okAsync(starting), () => okAsync(ready("claude-late"))]);
        await watchServerBoot(script.opts);
        expect(script.reads()).toBe(3);
        expect(script.sleeps()).toBe(2);
        expect(bootState().phase).toBe("ready");
    });

    test("a failed boot of the server publishes its actionable message", async () => {
        const failed: ServerState = {
            ...identity,
            phase: "failed",
            setupBusy: false,
            bootError: { code: "runtime_already_active", message: "pid 4821 holds it", detailLines: [] },
            ...failedAt,
        };
        await watchServerBoot(scripted([() => okAsync(failed)]).opts);
        expect(bootState()).toEqual({ phase: "failed", message: "pid 4821 holds it", recovery: "boot_again" });
    });

    test("a boot that failed for the provider login offers the sign-in, not a bare new boot", async () => {
        const failed: ServerState = {
            ...identity,
            phase: "failed",
            setupBusy: false,
            bootError: { code: "sign_in_required", message: "no provider login", detailLines: [] },
            ...failedAt,
        };
        await watchServerBoot(scripted([() => okAsync(failed)]).opts);
        expect(bootState()).toEqual({ phase: "failed", message: "no provider login", recovery: "sign_in" });
    });

    test("no server that answers settles the store as failed, and offers to start one", async () => {
        const unreachable: ClientError = {
            type: "unreachable",
            reason: "connection_failed",
            baseUrl: "http://127.0.0.1:8436",
            cause: new Error("ECONNREFUSED"),
        };
        await watchServerBoot(scripted([() => errAsync(unreachable)]).opts);
        const settled = bootState();
        expect(settled.phase).toBe("failed");
        if (settled.phase === "failed") expect(settled.message).toContain("`inflexa server status`");
        if (settled.phase === "failed") expect(settled.recovery).toBe("start_server");
    });

    test("a server that refuses the read is not offered a start: a start cannot change a refusal", async () => {
        const refused: ClientError = { type: "http", status: 401, body: { error: "unauthorized", message: "Send the token." } };
        await watchServerBoot(scripted([() => errAsync(refused)]).opts);
        const settled = bootState();
        expect(settled.phase).toBe("failed");
        if (settled.phase === "failed") expect(settled.recovery).toBeUndefined();
    });

    test("a second call while booting or ready is a no-op (it reads nothing)", async () => {
        const first = scripted([() => okAsync(starting), () => okAsync(ready("claude-first"))]);
        const pending = watchServerBoot(first.opts);
        const second = scripted([() => okAsync(ready("should-not-happen"))]);
        await watchServerBoot(second.opts);
        await pending;
        await watchServerBoot(second.opts);

        expect(second.reads()).toBe(0);
        const settled = bootState();
        if (settled.phase === "ready") expect(settled.model).toBe("claude-first");
    });
});

describe("the recovery of a failed boot", () => {
    const failed: ServerState = {
        ...identity,
        phase: "failed",
        setupBusy: false,
        bootError: { code: "sign_in_required", message: "no provider login", detailLines: [] },
        ...failedAt,
    };

    test("the sign-in runs, then the store reads the server again until it is ready", async () => {
        await watchServerBoot(scripted([() => okAsync(failed)]).opts);
        const { opts, calls } = loggedRecoveryOpts([() => okAsync(starting), () => okAsync(ready("claude-after"))]);
        await recoverServerBoot("sign_in", opts);
        // `inflexa up` sends the boot request itself, thus the store sends none.
        expect(calls).toEqual(["sign-in", "read", "read"]);
        expect(bootState().phase).toBe("ready");
    });

    test("a new boot is requested, then the store reads the server again until it settles", async () => {
        await watchServerBoot(scripted([() => okAsync(failed)]).opts);
        const { opts, calls } = loggedRecoveryOpts([() => okAsync(starting), () => okAsync(failed)]);
        await recoverServerBoot("boot_again", opts);
        expect(calls).toEqual(["boot", "read", "read"]);
        expect(bootState()).toEqual({ phase: "failed", message: "no provider login", recovery: "sign_in" });
    });

    test("a boot request that the server did not take settles as failed with nothing more to offer, and reads nothing", async () => {
        await watchServerBoot(scripted([() => okAsync(failed)]).opts);
        const refused: ClientError = { type: "unreachable", reason: "connection_failed", baseUrl: "http://127.0.0.1:8436", cause: null };
        const { opts, calls } = loggedRecoveryOpts([() => okAsync(ready("never"))], { requestBoot: () => errAsync(refused) });
        await recoverServerBoot("boot_again", opts);
        expect(calls).toEqual(["boot"]);
        const settled = bootState();
        expect(settled.phase).toBe("failed");
        if (settled.phase === "failed") expect(settled.recovery).toBeUndefined();
    });
});

describe("the start of a server from the chat", () => {
    const unreachable: ClientError = { type: "unreachable", reason: "connection_failed", baseUrl: "http://127.0.0.1:8436", cause: new Error("ECONNREFUSED") };

    test("the start after a crash runs the spawn path, then the store reads the server until it is ready", async () => {
        await watchServerBoot(scripted([() => errAsync(unreachable)]).opts);
        const { opts, calls } = loggedRecoveryOpts([() => okAsync(ready("claude-after"))], { startServer: () => Promise.resolve(ok(undefined)) });

        await recoverServerBoot("restart_server", opts);

        expect(calls).toEqual(["start", "read"]);
        expect(bootState().phase).toBe("ready");
    });

    test("the start runs the spawn path of an instance command, then the store reads the server until it is ready", async () => {
        await watchServerBoot(scripted([() => errAsync(unreachable)]).opts);
        const { opts, calls } = loggedRecoveryOpts([() => okAsync(starting), () => okAsync(ready("claude-after"))], {
            startServer: () => Promise.resolve(ok(undefined)),
        });

        const pending = recoverServerBoot("start_server", opts);
        // The start can take seconds, and the header must not keep saying that no server runs.
        expect(bootState().phase).toBe("booting");
        await pending;

        expect(calls).toEqual(["start", "read", "read"]);
        expect(bootState().phase).toBe("ready");
    });

    test("a start that failed offers the start again, with its reason, and reads nothing", async () => {
        await watchServerBoot(scripted([() => errAsync(unreachable)]).opts);
        const reason = "Could not start the Inflexa server: `inflexa server start` exited with code 1. See its log: /logs/server.log";
        const { opts, calls } = loggedRecoveryOpts([() => okAsync(ready("never"))], { startServer: () => Promise.resolve(err(reason)) });

        await recoverServerBoot("start_server", opts);

        expect(calls).toEqual(["start"]);
        expect(bootState()).toEqual({ phase: "failed", message: reason, recovery: "start_server" });
    });
});

// The poll of the chat asks the server at each tick (`checkServer`). The server pushes nothing, thus a stop
// shows only through a probe that gets no answer.
describe("the probe of the server at each poll tick", () => {
    const unreachable: ClientError = { type: "unreachable", reason: "connection_failed", baseUrl: "http://127.0.0.1:8436", cause: new Error("ECONNREFUSED") };
    const later = { ...identity, startedAt: "2026-10-03T12:00:00.000Z" };
    const failedBoot: ServerState = {
        ...identity,
        phase: "failed",
        setupBusy: false,
        bootError: { code: "runtime_already_active", message: "pid 4821 holds it", detailLines: [] },
        ...failedAt,
    };

    /** Let the boot that a probe follows read the server to its end. */
    async function settle(): Promise<void> {
        for (let i = 0; i < 3; i++) await Promise.sleep(0);
    }

    test("the server that the store saw ready still answers: the store stays ready", async () => {
        await watchServerBoot(scripted([() => okAsync(ready("m"))]).opts);

        expect(await checkServer(scripted([() => okAsync(ready("m"))]).opts)).toBe(true);
        expect(bootState().phase).toBe("ready");
    });

    // A crash leaves the discovery file, thus the probe finds a server that does not answer.
    test("a server that stopped answering turns the store from ready to failed, and the recovery is a start after a crash", async () => {
        await watchServerBoot(scripted([() => okAsync(ready("m"))]).opts);

        expect(await checkServer(scripted([() => errAsync(unreachable)]).opts)).toBe(false);

        const settled = bootState();
        expect(settled.phase).toBe("failed");
        if (settled.phase !== "failed") return;
        expect(settled.recovery).toBe("restart_server");
        expect(settled.message).toBe(
            `The Inflexa server at http://127.0.0.1:8436 stopped answering while this chat was open. It probably crashed. Its log is ${env.serverLogPath}.`,
        );
    });

    // A clean stop removes the discovery file, thus no server runs.
    test("a server that stopped cleanly turns the store from ready to failed, and the recovery is the start of a server", async () => {
        await watchServerBoot(scripted([() => okAsync(ready("m"))]).opts);
        const stopped: ClientError = { type: "unreachable", reason: "not_running", baseUrl: "http://127.0.0.1:8436", cause: null };

        expect(await checkServer(scripted([() => errAsync(stopped)]).opts)).toBe(false);

        const settled = bootState();
        expect(settled.phase).toBe("failed");
        if (settled.phase !== "failed") return;
        expect(settled.recovery).toBe("start_server");
        expect(settled.message).toContain("`inflexa server status`");
    });

    test("the next probe that gets no answer leaves the store as it is, thus the dialog opens one time", async () => {
        await watchServerBoot(scripted([() => okAsync(ready("m"))]).opts);
        await checkServer(scripted([() => errAsync(unreachable)]).opts);
        const stopped = bootState();

        await checkServer(scripted([() => errAsync(unreachable)]).opts);

        expect(bootState()).toBe(stopped);
    });

    test("a server that answers again after the stop brings the store back to ready", async () => {
        await watchServerBoot(scripted([() => okAsync(ready("m"))]).opts);
        await checkServer(scripted([() => errAsync(unreachable)]).opts);

        const back = scripted([
            () => okAsync({ ...later, phase: "starting", boot: noBoot, setupBusy: false }),
            () => okAsync({ ...later, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m2" } }),
        ]);
        expect(await checkServer(back.opts)).toBe(false);
        expect(bootState().phase).toBe("booting");
        await settle();

        expect(bootState()).toEqual({ phase: "ready", model: "m2", connection: { provider: "anthropic", mode: "cliproxy" } });
    });

    test("a different server between two probes is followed through its boot", async () => {
        await watchServerBoot(scripted([() => okAsync(ready("m"))]).opts);

        const restarted = scripted([
            () => okAsync({ ...later, phase: "starting", boot: noBoot, setupBusy: false }),
            () => okAsync({ ...later, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m2" } }),
        ]);
        expect(await checkServer(restarted.opts)).toBe(false);
        expect(bootState().phase).toBe("booting");
        await settle();

        expect(bootState().phase).toBe("ready");
        expect(
            await checkServer(
                scripted([() => okAsync({ ...later, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m2" } })]).opts,
            ),
        ).toBe(true);
    });

    test("a new server of a different API version is not followed, and the store says what `ensureServer` says", async () => {
        await watchServerBoot(scripted([() => okAsync(ready("m"))]).opts);
        const newer: ServerState = {
            ...later,
            version: "9.9.9",
            apiVersion: API_VERSION + 1,
            phase: "ready",
            connection: { provider: "anthropic", mode: "cliproxy", model: "m2" },
        };

        const probe = scripted([() => okAsync(newer)]);
        expect(await checkServer(probe.opts)).toBe(false);
        await settle();

        expect(probe.reads()).toBe(1);
        expect(bootState()).toEqual({ phase: "failed", message: describeServerError({ type: "api_mismatch", discovery: DISCOVERY, state: newer }) });

        // The next tick finds the same server: the store stays as it is, and still follows nothing.
        const mismatch = bootState();
        await checkServer(scripted([() => okAsync(newer)]).opts);
        await settle();
        expect(bootState()).toBe(mismatch);
    });

    test("a boot that failed and still fails is left as it is, thus its dialog does not open again at each tick", async () => {
        await watchServerBoot(scripted([() => okAsync(failedBoot)]).opts);
        const failed = bootState();

        expect(await checkServer(scripted([() => okAsync(failedBoot)]).opts)).toBe(false);

        expect(bootState()).toBe(failed);
    });
});

// The chat offers the recovery of each failed boot in a dialog. A boot can reach ready by a different path
// while the dialog waits for its answer: a different client starts the server, and the poll follows it.
describe("the dialog that offers the recovery of a failed boot", () => {
    let dispose: (() => void) | null = null;
    afterEach(() => {
        dispose?.();
        dispose = null;
        dialogClear();
    });

    function mount(): void {
        createRoot((d) => {
            dispose = d;
            watchBootRecovery(() => () => null);
        });
    }

    test("it opens at a failed boot, and closes when the boot reaches ready by a different path", () => {
        mount();
        __setBootStateForTest({ phase: "failed", message: "No Inflexa server answers.", recovery: "start_server" });
        expect(dialogIsOpen()).toBe(true);

        __setBootStateForTest({ phase: "booting" });
        expect(dialogIsOpen()).toBe(true);
        __setBootStateForTest({ phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } });

        expect(dialogIsOpen()).toBe(false);
    });

    test("a dialog that the person opened over it stays open", () => {
        mount();
        __setBootStateForTest({ phase: "failed", message: "No Inflexa server answers.", recovery: "start_server" });
        dialogPush(() => null);

        __setBootStateForTest({ phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } });

        expect(dialogIsOpen()).toBe(true);
    });
});

// A server in `setup_required` is not a failed boot: the store settles at its own setup state, and the chat offers the
// first missing step. A Postgres job that runs keeps the store reading the server, thus the header shows its step.
describe("the setup state of the boot store", () => {
    const setupRequired = (missing: SetupStepId[], postgresJob: PostgresJob | null = null): ServerState => ({
        ...identity,
        phase: "setup_required",
        missing,
        postgresJob,
        setupBusy: false,
    });
    const runningJob = (step: PostgresStepId): PostgresJob => ({
        state: "running",
        startedAt: identity.startedAt,
        step: { id: step, startedAt: identity.startedAt },
        done: [],
    });
    const failedJob: PostgresJob = {
        state: "failed",
        startedAt: identity.startedAt,
        failedAt: identity.startedAt,
        failedStep: "containers",
        message: "the postgres container exited with code 1",
        reason: null,
        done: [],
    };

    afterEach(() => __resetNoticesForTest());

    /** Let the boot that a probe follows read the server to its end. */
    async function settle(): Promise<void> {
        for (let i = 0; i < 3; i++) await Promise.sleep(0);
    }

    test("a server in `setup_required` with no job settles the store at `setup` with the missing steps, and reads one time", async () => {
        const script = scripted([() => okAsync(setupRequired(["engine", "postgres", "connection", "embedding"]))]);
        await watchServerBoot(script.opts);
        expect(bootState()).toEqual({ phase: "setup", missing: ["engine", "postgres", "connection", "embedding"], job: null });
        expect(script.reads()).toBe(1);
        expect(script.sleeps()).toBe(0);
    });

    test("a failed job settles at `setup` with the job, thus the chat offers the step again with its message", async () => {
        await watchServerBoot(scripted([() => okAsync(setupRequired(["postgres"], failedJob))]).opts);
        expect(bootState()).toEqual({ phase: "setup", missing: ["postgres"], job: failedJob });
    });

    test("a job that runs keeps the store reading, publishes `setup` with the job at each read, and settles when the job ends", async () => {
        const seen: BootState[] = [];
        const answers = [
            () => okAsync(setupRequired(["postgres"], runningJob("compose_file"))),
            () => okAsync(setupRequired(["postgres"], runningJob("images"))),
            () => okAsync(setupRequired(["connection"], { state: "succeeded", startedAt: identity.startedAt, endedAt: identity.startedAt, done: [] })),
        ];
        const script = scripted(answers);
        const opts: ServerCheckOpts = {
            ...script.opts,
            sleep: async (ms) => {
                seen.push(bootState());
                await script.opts.sleep(ms);
            },
        };

        await watchServerBoot(opts);

        expect(seen).toEqual([
            { phase: "setup", missing: ["postgres"], job: runningJob("compose_file") },
            { phase: "setup", missing: ["postgres"], job: runningJob("images") },
        ]);
        expect(bootState()).toMatchObject({ phase: "setup", missing: ["connection"], job: { state: "succeeded" } });
        expect(script.reads()).toBe(3);
    });

    test("a job that succeeds and boots the server: the store shows the boot, not the step of the job that ended", async () => {
        const seen: BootState[] = [];
        const script = scripted([() => okAsync(setupRequired(["postgres"], runningJob("database"))), () => okAsync(starting), () => okAsync(ready("m"))]);
        const opts: ServerCheckOpts = {
            ...script.opts,
            sleep: async (ms) => {
                seen.push(bootState());
                await script.opts.sleep(ms);
            },
        };

        await watchServerBoot(opts);

        expect(seen[1]).toEqual({ phase: "booting" });
        expect(bootState().phase).toBe("ready");
    });

    test("a tick in `setup` does not follow a server that is still in `setup_required` with no job, thus the dialog stays", async () => {
        await watchServerBoot(scripted([() => okAsync(setupRequired(["engine"]))]).opts);
        const offered = bootState();

        const probe = scripted([() => okAsync(setupRequired(["engine"]))]);
        expect(await checkServer(probe.opts)).toBe(false);
        await settle();

        expect(bootState()).toBe(offered);
        expect(probe.reads()).toBe(1);
    });

    test("a tick in `setup` follows a server in a different phase", async () => {
        await watchServerBoot(scripted([() => okAsync(setupRequired(["connection"]))]).opts);

        const probe = scripted([() => okAsync(starting), () => okAsync(ready("m"))]);
        expect(await checkServer(probe.opts)).toBe(false);
        expect(bootState().phase).toBe("booting");
        await settle();

        expect(bootState().phase).toBe("ready");
    });

    test("a tick in `setup` follows a job that a different client started, and shows its step", async () => {
        await watchServerBoot(scripted([() => okAsync(setupRequired(["postgres"]))]).opts);
        const seen: BootState[] = [];
        const probe = scripted([
            () => okAsync(setupRequired(["postgres"], runningJob("images"))),
            () => okAsync(setupRequired(["postgres"], runningJob("images"))),
            () => okAsync(setupRequired(["postgres"], failedJob)),
        ]);
        const opts: ServerCheckOpts = {
            ...probe.opts,
            sleep: async (ms) => {
                seen.push(bootState());
                await probe.opts.sleep(ms);
            },
        };

        await checkServer(opts);
        await settle();

        expect(seen).toEqual([{ phase: "setup", missing: ["postgres"], job: runningJob("images") }]);
        expect(bootState()).toEqual({ phase: "setup", missing: ["postgres"], job: failedJob });
        expect(probe.reads()).toBe(3);
    });

    // A crash leaves the discovery file, thus the probe finds a server that does not answer.
    test("a server in `setup` that stopped answering turns the store to `failed`, and the recovery is a start after a crash", async () => {
        await watchServerBoot(scripted([() => okAsync(setupRequired(["engine"]))]).opts);
        const unreachable: ClientError = {
            type: "unreachable",
            reason: "connection_failed",
            baseUrl: "http://127.0.0.1:8436",
            cause: new Error("ECONNREFUSED"),
        };

        expect(await checkServer(scripted([() => errAsync(unreachable)]).opts)).toBe(false);

        expect(bootState()).toEqual({
            phase: "failed",
            message: `The Inflexa server at http://127.0.0.1:8436 stopped answering while this chat was open. It probably crashed. Its log is ${env.serverLogPath}.`,
            recovery: "restart_server",
        });
    });

    // A clean stop removes the discovery file, thus no server runs.
    test("a server in `setup` that stopped cleanly turns the store to `failed`, and the recovery is the start of a server", async () => {
        await watchServerBoot(scripted([() => okAsync(setupRequired(["postgres"], failedJob))]).opts);
        const stopped: ClientError = { type: "unreachable", reason: "not_running", baseUrl: "http://127.0.0.1:8436", cause: null };

        expect(await checkServer(scripted([() => errAsync(stopped)]).opts)).toBe(false);

        const settled = bootState();
        expect(settled).toMatchObject({ phase: "failed", recovery: "start_server" });
        expect(settled.phase === "failed" ? settled.message : "").toContain("`inflexa server status`");
    });

    test("a probe in `setup` that the server answers with an error leaves the store, thus the dialog stays", async () => {
        await watchServerBoot(scripted([() => okAsync(setupRequired(["engine"]))]).opts);
        const offered = bootState();
        const refused: ClientError = { type: "http", status: 500, body: { error: "internal_error", message: "The server failed to handle the request." } };

        expect(await checkServer(scripted([() => errAsync(refused)]).opts)).toBe(false);

        expect(bootState()).toBe(offered);
    });

    test("a tick while the store follows a job reads nothing more", async () => {
        __setBootStateForTest({ phase: "setup", missing: ["postgres"], job: runningJob("images") });
        const followed = bootState();

        expect(await checkServer(scripted([() => okAsync(ready("m"))]).opts)).toBe(false);
        await settle();

        expect(bootState()).toBe(followed);
    });

    /** Setup step opts over a scripted watch, with a log of each step call and each read. */
    function loggedSetupOpts(answers: (() => ResultAsync<ServerState, ClientError>)[], refusal: ClientError | null = null) {
        const calls: string[] = [];
        const watch = scripted(answers);
        const answer = (call: string): ResultAsync<unknown, ClientError> => {
            calls.push(call);
            return refusal === null ? okAsync(undefined) : errAsync(refusal);
        };
        const opts: SetupStepOpts = {
            ...watch.opts,
            readState: () => {
                calls.push("read");
                return watch.opts.readState();
            },
            selectEngine: (runtime) => answer(`engine ${runtime}`),
            startPostgres: () => answer("postgres"),
            useLocalEmbedder: () => answer("embedding"),
        };
        return { opts, calls };
    }

    test.each([
        [{ kind: "engine", runtime: "docker" } as const, "engine docker"],
        [{ kind: "engine", runtime: "podman" } as const, "engine podman"],
        [{ kind: "postgres" } as const, "postgres"],
        [{ kind: "embedding" } as const, "embedding"],
    ])("the step %o sends its route, then the store follows the boot of the server", async (action, call) => {
        __setBootStateForTest({ phase: "setup", missing: ["engine", "postgres", "embedding"], job: null });
        const { opts, calls } = loggedSetupOpts([() => okAsync(starting), () => okAsync(ready("m"))]);

        await runSetupStep(action, opts);

        expect(calls).toEqual([call, "read", "read"]);
        expect(bootState().phase).toBe("ready");
        expect(currentNotice()).toBeNull();
    });

    test("a refused step shows its message, and the store settles at `setup` again, which offers the step again", async () => {
        __setBootStateForTest({ phase: "setup", missing: ["engine"], job: null });
        const refusal: ClientError = {
            type: "http",
            status: 409,
            body: { error: "conflict", message: "Docker is installed but not running." },
        };
        const { opts, calls } = loggedSetupOpts([() => okAsync(setupRequired(["engine"]))], refusal);

        await runSetupStep({ kind: "engine", runtime: "docker" }, opts);

        expect(calls).toEqual(["engine docker", "read"]);
        expect(currentNotice()).toEqual({ kind: "error", text: describeClientError(refusal) });
        expect(currentNotice()?.text).toContain("Docker is installed but not running.");
        expect(bootState()).toEqual({ phase: "setup", missing: ["engine"], job: null });
    });
});

// The chat offers the first missing setup step in a dialog at each settle at `setup` with no job that runs.
describe("the dialog that offers a setup step", () => {
    let dispose: (() => void) | null = null;
    afterEach(() => {
        dispose?.();
        dispose = null;
        dialogClear();
    });

    function mount(offerOf: Parameters<typeof watchSetupOffer>[0]): void {
        createRoot((d) => {
            dispose = d;
            watchSetupOffer(offerOf);
        });
    }

    test("it opens at a settle at `setup`, with the boot state of that settle, and closes when the boot reaches ready", async () => {
        const offers: BootState[] = [];
        mount((boot) => {
            offers.push(boot);
            return Promise.resolve(() => null);
        });
        const setup: BootState = { phase: "setup", missing: ["engine"], job: null };
        __setBootStateForTest(setup);
        await Promise.sleep(0);
        expect(offers).toEqual([setup]);
        expect(dialogIsOpen()).toBe(true);

        __setBootStateForTest({ phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } });
        expect(dialogIsOpen()).toBe(false);
    });

    test("no offer while a Postgres job runs", async () => {
        let offers = 0;
        mount(() => {
            offers += 1;
            return Promise.resolve(() => null);
        });
        __setBootStateForTest({
            phase: "setup",
            missing: ["postgres"],
            job: { state: "running", startedAt: identity.startedAt, step: null, done: [] },
        });
        await Promise.sleep(0);
        expect(offers).toBe(0);
        expect(dialogIsOpen()).toBe(false);
    });

    test("an offer whose boot state changed while it read the server is dropped", async () => {
        const read = Promise.withResolvers<undefined>();
        mount(async () => {
            await read.promise;
            return () => null;
        });
        __setBootStateForTest({ phase: "setup", missing: ["engine"], job: null });
        __setBootStateForTest({ phase: "booting" });
        read.resolve(undefined);
        await Promise.sleep(0);
        expect(dialogIsOpen()).toBe(false);
    });

    test("an offer of nothing opens no dialog", async () => {
        mount(() => Promise.resolve(null));
        __setBootStateForTest({ phase: "setup", missing: ["engine"], job: null });
        await Promise.sleep(0);
        expect(dialogIsOpen()).toBe(false);
    });

    test('an offer again after "not now": the same `setup` state as a new object opens the offer again', async () => {
        const offers: BootState[] = [];
        mount((boot) => {
            offers.push(boot);
            return Promise.resolve(() => null);
        });
        const setup: BootState = { phase: "setup", missing: ["postgres"], job: null };
        __setBootStateForTest(setup);
        await Promise.sleep(0);
        dialogClear();
        expect(dialogIsOpen()).toBe(false);

        expect(offerSetupAgain()).toBe(true);
        await Promise.sleep(0);

        expect(bootState()).not.toBe(setup);
        expect(bootState()).toEqual(setup);
        expect(offers).toEqual([setup, setup]);
        expect(dialogIsOpen()).toBe(true);
    });

    test("an offer again after a failed Postgres job republishes the state with the job", () => {
        const failed: BootState = {
            phase: "setup",
            missing: ["postgres"],
            job: {
                state: "failed",
                startedAt: identity.startedAt,
                failedAt: identity.startedAt,
                failedStep: "containers",
                message: "no",
                reason: null,
                done: [],
            },
        };
        __setBootStateForTest(failed);
        expect(offerSetupAgain()).toBe(true);
        expect(bootState()).not.toBe(failed);
        expect(bootState()).toEqual(failed);
    });

    const noOffer: [string, BootState][] = [
        ["idle", { phase: "idle" }],
        ["booting", { phase: "booting" }],
        ["ready", { phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } }],
        ["failed", { phase: "failed", message: "postgres unreachable" }],
        [
            "setup with a Postgres job that runs",
            { phase: "setup", missing: ["postgres"], job: { state: "running", startedAt: identity.startedAt, step: null, done: [] } },
        ],
    ];

    test.each(noOffer)("no offer again in the phase %s: it gives false, the store keeps its object, and no offer opens", async (_phase, state) => {
        let offers = 0;
        mount(() => {
            offers += 1;
            return Promise.resolve(() => null);
        });
        __setBootStateForTest(state);
        const before = bootState();

        expect(offerSetupAgain()).toBe(false);
        await Promise.sleep(0);

        expect(bootState()).toBe(before);
        expect(offers).toBe(0);
        expect(dialogIsOpen()).toBe(false);
    });

    test("a dialog that the person opened over the offer stays open at ready", async () => {
        mount(() => Promise.resolve(() => null));
        __setBootStateForTest({ phase: "setup", missing: ["engine"], job: null });
        await Promise.sleep(0);
        dialogPush(() => null);

        __setBootStateForTest({ phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } });

        expect(dialogIsOpen()).toBe(true);
    });
});

// The agent-models store mirrors `GET /api/v1/agents` of the server. These drive the store over a fake read
// and assert the reactive cell tracks it: seeded at the ready edge, and read again where the chat stops being
// busy, because a switch that waits for idle lands when the agent work settles.
describe("agent-models store (watchAgentModels)", () => {
    afterEach(() => setChatStatus("idle"));

    const opus: AgentSelection = { model: "claude-opus-4-8", effort: "high" };
    const sonnet: AgentSelection = { model: "claude-sonnet-4-5", effort: "medium" };
    const haiku: AgentSelection = { model: "claude-haiku-5-5", effort: "low" };

    /** An agent list with each role on `selection`, and `pending` on the conversation agent. */
    function agents(current: AgentSelection | null, pending: AgentSelection | null = null): AgentList {
        return {
            agents: [
                { role: "conversation", saved: current, effort: "high", current, pending, auto: true },
                { role: "sandbox", saved: sonnet, effort: "medium", current: current === null ? null : sonnet, pending: null, auto: true },
                { role: "observer", saved: haiku, effort: "low", current: current === null ? null : haiku, pending: null, auto: true },
            ],
            auto: true,
        };
    }

    /** A read that answers with the next of `answers` (the last one repeats), and counts the reads. */
    function scriptedAgents(answers: AgentList[]): { read: () => ResultAsync<AgentList, ClientError>; reads: () => number } {
        let reads = 0;
        return { read: () => okAsync(present(answers[Math.min(reads++, answers.length - 1)])), reads: () => reads };
    }

    test("stays empty before ready, then seeds each agent's current model at the ready edge", async () => {
        const script = scriptedAgents([agents(opus)]);
        let dispose!: () => void;
        createRoot((d) => {
            dispose = d;
            watchAgentModels(script.read);
        });
        try {
            expect(agentModels().current).toEqual({ conversation: "", sandbox: "", observer: "" });
            expect(agentModels().efforts).toBeNull();
            expect(script.reads()).toBe(0);
            await watchServerBoot(scripted([() => okAsync(ready("claude-opus-4-8"))]).opts);
            await Promise.sleep(0);
            expect(agentModels().current).toEqual({ conversation: "claude-opus-4-8", sandbox: "claude-sonnet-4-5", observer: "claude-haiku-5-5" });
            expect(agentModels().efforts).toEqual({ conversation: "high", sandbox: "medium", observer: "low" });
        } finally {
            dispose();
        }
    });

    test("a switch scheduled behind work shows as pending, and the edge where the chat stops being busy reads it landed", async () => {
        const script = scriptedAgents([agents(opus, sonnet), agents(sonnet)]);
        let dispose!: () => void;
        createRoot((d) => {
            dispose = d;
            watchAgentModels(script.read);
        });
        try {
            await watchServerBoot(scripted([() => okAsync(ready("claude-opus-4-8"))]).opts);
            await Promise.sleep(0);
            expect(agentModels().pending.get("conversation")).toEqual(sonnet);
            expect(agentModels().current.conversation).toBe("claude-opus-4-8");

            setChatStatus("busy");
            await Promise.sleep(0);
            expect(script.reads()).toBe(1);
            setChatStatus("idle");
            await Promise.sleep(0);

            expect(script.reads()).toBe(2);
            expect(agentModels().current.conversation).toBe("claude-sonnet-4-5");
            expect(agentModels().pending.size).toBe(0);
        } finally {
            dispose();
        }
    });

    test("an agent with no runtime selection keeps the efforts unknown", async () => {
        await refreshAgentModels(scriptedAgents([agents(null)]).read);
        expect(agentModels().efforts).toBeNull();
        expect(agentModels().current.conversation).toBe("");
    });

    test("a failed read keeps the store as it was", async () => {
        await refreshAgentModels(scriptedAgents([agents(opus)]).read);
        await refreshAgentModels(() => errAsync({ type: "unreachable", reason: "connection_failed", baseUrl: "http://127.0.0.1:1", cause: null }));
        expect(agentModels().current.conversation).toBe("claude-opus-4-8");
    });
});
