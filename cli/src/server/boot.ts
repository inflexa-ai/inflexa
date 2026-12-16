import type { MakeSessionPagePublisher } from "@inflexa-ai/harness";
import { err, ok, type Result } from "neverthrow";

import pkg from "../../package.json";
import {
    API_VERSION,
    type BootRequest,
    type EngineBootErrorCode,
    type OtherBootErrorCode,
    type BootPullProgress,
    type BootStepDone,
    type BootStepId,
    type BootStepRunning,
    type ServerBootError,
    type ServerBootState,
    type ServerIdentity,
} from "../api/server.ts";
import type { PostgresJob, SetupStepId } from "../api/setup.ts";
import { causeDetailLines, describeCause } from "../lib/cause.ts";
import { selectedRuntime, SWITCH_RUNTIME_HINT } from "../lib/config.ts";
import { readyEngine, type ContainerRuntime, type EngineApp, type EngineStartError } from "../lib/container.ts";
import { env, visibleBootError } from "../lib/env.ts";
import { getLogger } from "../lib/log.ts";
import { resolveHarnessConfig, resolveModelConnection } from "../modules/harness/config.ts";
import { bootHarnessRuntime, describeBootError, type HarnessBootError, type HarnessRuntime } from "../modules/harness/runtime.ts";
import { ensureProxyReady } from "../modules/infra/setup.ts";
import { collectStoreDebris } from "../modules/libs/store.ts";
import { sourceStoreOf, sourceWork } from "./source_queue.ts";

/**
 * The boot of the harness runtime inside the server, as the routes see it. `R` is the handle that a route gets
 * from `runtime()`. A route that reads only a part of it is generic over `R`, and a test gives a small handle.
 */
export type ServerBoot<R = HarnessRuntime> = {
    /** The boot part of the body of `GET /api/v1/server`: the route joins the stop. */
    state(): ServerBootState;
    /** The booted runtime, or `null` until the phase is `ready`. */
    runtime(): R | null;
    /**
     * Start a boot attempt when none runs and none succeeded: at the start of the server, and again after
     * `setup_required` or `failed`. Otherwise it does nothing, also with a `request` that the running attempt did not
     * get. A runtime that is ready never boots again, because DBOS registers its workflows one time for each process.
     * The promise settles when the attempt settles. It never rejects.
     */
    start(request?: BootRequest): Promise<void>;
};

/** The part of the runtime that the boot holder reads: the connection identity and the conversation model. */
export type BootedRuntime = Pick<HarnessRuntime, "connection"> & { readonly conversation: Pick<HarnessRuntime["conversation"], "model"> };

/** The work of a boot, and the reactions to its outcome. Tests replace each one. `R` is the runtime handle that the boot gives. */
export type ServerBootOpts<R extends BootedRuntime = HarnessRuntime> = {
    /** The setup gate that each attempt reads before its first step: the missing setup steps, in order. It writes nothing. */
    readonly missingSetup: () => Promise<SetupStepId[]>;
    /** The last Postgres job of the setup, which the phase `setup_required` shows. */
    readonly postgresJob: () => PostgresJob | null;
    /**
     * Make the machine ready (containers, proxy, embedder), then boot the harness runtime. It starts the selected engine
     * only with `startEngine`. It reports its steps through `progress`, and it binds `makeSessionPagePublisher` on the
     * runtime when that value is present.
     */
    readonly boot: (
        progress: BootProgressOpts,
        startEngine: boolean,
        makeSessionPagePublisher?: MakeSessionPagePublisher,
    ) => Promise<Result<R, ServerBootError>>;
    /** The hosted view of a report page: the realization over the grant store of this server. */
    readonly makeSessionPagePublisher?: MakeSessionPagePublisher;
    /** The clock of the step times. */
    readonly now: () => Date;
    /** Runs one time at the ready edge. */
    readonly onReady: (runtime: R) => void;
    /** Runs when an attempt settles, with the new state. */
    readonly onSettle: (state: ServerBootState) => void;
};

/** The callbacks that the holder binds to one boot attempt. After the attempt settles, they do nothing. */
export type BootProgressOpts = {
    /** The boot starts the step `id`. The step that ran before it ends. */
    readonly onStep: (id: BootStepId) => void;
    /** The pull of the missing images moved bytes. It changes the state only while the step `images` runs. */
    readonly onPullProgress: (progress: BootPullProgress) => void;
    /** The start command of `app` started. It changes the state only while the step `container_engine` runs. */
    readonly onEngineStart: (app: EngineApp) => void;
};

/** The production {@link ServerBootOpts}, except the setup gate: the composition root gives the one of its setup service. */
export const DEFAULT_SERVER_BOOT_OPTS: Omit<ServerBootOpts, "missingSetup" | "postgresJob"> = {
    boot: bootServerRuntime,
    now: () => new Date(),
    onReady: (runtime) => {
        collectDebrisAtReady();
        // In the background: each route serves during the start sweep, and the queues of the sources start after it.
        void sourceWork.start({ store: sourceStoreOf(runtime.pool), profiles: runtime.sourceProfiles });
    },
    onSettle: () => undefined,
};

/** The phase without the runtime: the runtime handle is kept apart, because no client gets it. */
type Phase<R> =
    | { phase: "setup_required"; missing: SetupStepId[] }
    | { phase: "starting"; attemptStartedAt: string; step: BootStepRunning | null; done: BootStepDone[] }
    | { phase: "ready"; runtime: R }
    | { phase: "failed"; bootError: ServerBootError; attemptStartedAt: string; failedAt: string; failedStep: BootStepId | null };

/**
 * Make the boot holder of one server process. The phase is `starting` from the first moment, because the
 * server starts the boot right after it binds its port. Before the first attempt starts, the attempt start is
 * the start of the server, with no step.
 */
export function createServerBoot<R extends BootedRuntime>(startedAt: Date, opts: ServerBootOpts<R>): ServerBoot<R> {
    let current: Phase<R> = { phase: "starting", attemptStartedAt: startedAt.toISOString(), step: null, done: [] };
    let attempt: Promise<void> | null = null;

    function state(): ServerBootState {
        const base: ServerIdentity = { version: pkg.version, apiVersion: API_VERSION, startedAt: startedAt.toISOString() };
        switch (current.phase) {
            case "setup_required":
                return { ...base, phase: "setup_required", missing: [...current.missing], postgresJob: opts.postgresJob() };
            case "starting":
                return {
                    ...base,
                    phase: "starting",
                    boot: { attemptStartedAt: current.attemptStartedAt, step: current.step === null ? null : { ...current.step }, done: [...current.done] },
                };
            case "ready":
                return {
                    ...base,
                    phase: "ready",
                    connection: {
                        provider: current.runtime.connection.provider,
                        mode: current.runtime.connection.mode,
                        model: current.runtime.conversation.model,
                    },
                };
            case "failed":
                return {
                    ...base,
                    phase: "failed",
                    bootError: current.bootError,
                    attemptStartedAt: current.attemptStartedAt,
                    failedAt: current.failedAt,
                    failedStep: current.failedStep,
                };
            default: {
                const exhaustive: never = current;
                throw new Error(`unhandled boot phase: ${JSON.stringify(exhaustive)}`);
            }
        }
    }

    function settle(next: Phase<R>): void {
        current = next;
        attempt = null;
        if (next.phase === "ready") opts.onReady(next.runtime);
        opts.onSettle(state());
    }

    function fail(running: Extract<Phase<R>, { phase: "starting" }>, bootError: ServerBootError): Phase<R> {
        return {
            phase: "failed",
            bootError,
            attemptStartedAt: running.attemptStartedAt,
            failedAt: opts.now().toISOString(),
            failedStep: running.step?.id ?? null,
        };
    }

    /** The setup gate first: a missing step ends the attempt before its first boot step, and writes nothing. */
    async function runAttempt(running: Extract<Phase<R>, { phase: "starting" }>, progress: BootProgressOpts, startEngine: boolean): Promise<Phase<R>> {
        const missing = await opts.missingSetup();
        if (missing.length > 0) return { phase: "setup_required", missing };
        const result = await opts.boot(progress, startEngine, opts.makeSessionPagePublisher);
        return result.match(
            (runtime): Phase<R> => ({ phase: "ready", runtime }),
            (bootError): Phase<R> => fail(running, bootError),
        );
    }

    function start(request: BootRequest = {}): Promise<void> {
        if (attempt !== null) return attempt;
        if (current.phase === "ready") return Promise.resolve();
        const running: Extract<Phase<R>, { phase: "starting" }> = { phase: "starting", attemptStartedAt: opts.now().toISOString(), step: null, done: [] };
        current = running;
        // `settle` replaces `current`, so a callback that runs after its attempt settled sees another object and does nothing.
        const progress: BootProgressOpts = {
            onStep(id) {
                if (current !== running) return;
                const at = opts.now().toISOString();
                if (running.step !== null) running.done.push({ id: running.step.id, startedAt: running.step.startedAt, endedAt: at });
                running.step = { id, startedAt: at };
            },
            onPullProgress(pull) {
                if (current !== running || running.step?.id !== "images") return;
                running.step.progress = pull;
            },
            onEngineStart(app) {
                if (current !== running || running.step?.id !== "container_engine") return;
                running.step.app = app;
            },
        };
        // The second handler keeps the phase from staying `starting` forever when the gate or the boot throws past
        // its own Result channel.
        attempt = runAttempt(running, progress, request.startEngine === true).then(settle, (cause: unknown) =>
            settle(fail(running, visibleBootError({ code: "runtime_boot_failed", message: describeCause(cause), detailLines: causeDetailLines(cause) }))),
        );
        return attempt;
    }

    return {
        state,
        runtime: () => (current.phase === "ready" ? current.runtime : null),
        start,
    };
}

/**
 * The boot that the TUI did before the split: the model connection gate, the container and proxy gate,
 * the harness config gate, then the runtime boot. The server boots with no analysis: the runtime resolves
 * the farm inventory of each analysis from the session of each call.
 */
async function bootServerRuntime(
    progress: BootProgressOpts,
    startEngine: boolean,
    makeSessionPagePublisher?: MakeSessionPagePublisher,
): Promise<Result<HarnessRuntime, ServerBootError>> {
    const connection = resolveModelConnection();
    if (connection.configError) return err(fromHarnessBootError({ type: "model_connection_invalid", issues: connection.configError.issues }));

    progress.onStep("container_engine");
    const engine = await bootEngine(startEngine, progress.onEngineStart);
    if (engine.isErr()) return err(engine.error);

    // The boot never asks for a provider login: the server runs in the background, and a prompt would stop the
    // boot until someone answers it. A missing or dead login fails the boot with
    // the remedy. The user runs `inflexa up`, which signs in and then sends `POST /api/v1/server/boot`.
    const infra = await ensureProxyReady(engine.value, connection.mode, {
        interactiveLogin: false,
        onStep: progress.onStep,
        onPullProgress: progress.onPullProgress,
    });
    if (infra.isErr()) {
        return err(
            visibleBootError({ code: infra.error.signInRequired ? "sign_in_required" : "infra_unready", message: infra.error.message, detailLines: [] }),
        );
    }

    progress.onStep("runtime");
    const config = resolveHarnessConfig();
    if (config.configError) return err(fromHarnessBootError({ type: "harness_config_invalid", issues: config.configError.issues }));

    const queueSourcePass = (sourceId: string): void => void sourceWork.pass(sourceId, "attach");
    return (await bootHarnessRuntime({ config, makeSessionPagePublisher, queueSourcePass })).mapErr(fromHarnessBootError);
}

/**
 * The selected engine, started on a start request when it does not run. The setup gate passed, thus the setup is
 * complete and the person selected this engine: only here, and only for the start request of Inflexa Pro, does
 * Inflexa start an engine. It reads the selection, and never detects and pins a different engine.
 */
async function bootEngine(startEngine: boolean, onEngineStart: (app: EngineApp) => void): Promise<Result<ContainerRuntime, ServerBootError>> {
    const rt = selectedRuntime();
    if (rt === null) return err({ code: "infra_unready", message: "No container engine is selected. Select one in the setup.", detailLines: [] });
    const ready = await readyEngine(rt, { start: startEngine, onStart: onEngineStart });
    if (ready.isErr()) {
        const { type, message, app, version, waitedMs } = ready.error;
        // A start that failed is not a selection that does not answer, thus only a probe fault names the way off the selection.
        const remedy = type === "start_failed" || type === "start_timeout" ? message : `${message}\n${SWITCH_RUNTIME_HINT}`;
        return err(visibleBootError({ code: ENGINE_CODES[type], engine: rt.id, app, version, waitedMs, message: remedy, detailLines: [] }));
    }
    return ok(rt);
}

const ENGINE_CODES = {
    not_installed: "engine_not_found",
    denied: "engine_denied",
    not_running: "engine_not_running",
    start_failed: "engine_start_failed",
    start_timeout: "engine_start_timeout",
} as const satisfies Record<EngineStartError["type"], EngineBootErrorCode>;

/**
 * The server error of `e`, visible as each reader prints it: the 503 body, the state answer, and the server log. Each
 * harness boot error type is a code. A type that {@link OtherBootErrorCode} does not list breaks the build here.
 */
function fromHarnessBootError(e: HarnessBootError): ServerBootError {
    const code: OtherBootErrorCode = e.type;
    return visibleBootError({ code, message: describeBootError(e), detailLines: "cause" in e ? causeDetailLines(e.cause) : [] });
}

/**
 * The one boot-time debris pass of the package store, fire-and-forget at the ready edge. It sweeps what a
 * crashed session left, it yields to any live work, and it starts no container when there is nothing to
 * free. Only a pass that freed something writes a log line.
 */
function collectDebrisAtReady(): void {
    void collectStoreDebris(env.packageStoreDir).then((collected) =>
        collected.match(
            (outcome) => {
                if (outcome.swept) getLogger("server").info({ dirs: outcome.dirs, reports: outcome.reports }, "collected package-store debris");
            },
            (error) => getLogger("server").debug({ err: error }, "the boot debris pass did not run"),
        ),
    );
}
