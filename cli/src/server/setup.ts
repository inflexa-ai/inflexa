import { err, ok, type Result } from "neverthrow";

import type { PostgresSettings } from "../api/machine.ts";
import type {
    ConnectionSetup,
    EmbeddingSetup,
    EngineProbe,
    EngineSetup,
    PostgresJob,
    PostgresJobReason,
    PostgresSetup,
    PostgresStepDone,
    PostgresStepId,
    PostgresStepRunning,
    SetupPostgresRequest,
    SetupStepId,
} from "../api/setup.ts";
import { describeCause } from "../lib/cause.ts";
import { readConfig, selectedRuntime, type ConfigError } from "../lib/config.ts";
import { ensureReady, runtimeIds, runtimes, type ContainerRuntime, type ContainerRuntimeId, type EngineNotReadyError } from "../lib/container.ts";
import { env } from "../lib/env.ts";
import { instanceLockHolder, SETUP_RUN_LOCK_KEY } from "../lib/lock.ts";
import { getLogger } from "../lib/log.ts";
import { runEvery } from "../lib/timer.ts";
import { resolveEmbedder } from "../modules/embedding/resolve.ts";
import { modelsChosen, resolveModelConnection } from "../modules/harness/config.ts";
import type { ConnectionMode } from "../modules/infra/compose.ts";
import type { OAuthAccountKind } from "../modules/infra/oauth_accounts.ts";
import type { PostgresConnection } from "../modules/infra/postgres_types.ts";
import {
    postgresSetupFinished,
    providerKindForSlug,
    provisionPostgresStack,
    readProviderCredentials,
    savePostgresAnswers,
    selectEngine,
    startStoppedProxy,
    type EngineRefusal,
    type PostgresStackOpts,
    type PostgresStepFault,
    type ProviderCredentials,
    type SetupRefusal,
} from "../modules/infra/setup.ts";
import { postgresSettings } from "../modules/infra/postgres.ts";
import type { ServerBoot } from "./boot.ts";

/** The mode and the vendor of the model connection, and whether its `models` block is not valid. */
export type SetupConnection = { readonly mode: ConnectionMode; readonly provider: string; readonly invalid: boolean };

const POSTGRES_BUSY = "A Postgres setup job runs. Wait for its end.";

/** The 409 of a change of a setting that the boot reads, while an `inflexa setup` run writes the settings. A GUI shows it. */
export const SETUP_RUN_CONFLICT = "A setup in a terminal of this machine changes the settings now. Try again when it ends.";

/** What the setup service reads and runs. Tests replace each one, because a real probe spawns the engine. */
export type SetupServiceOpts = {
    /** The pid of the live `inflexa setup` run that holds its marker, or `null`. It must not await: the gate reads it first. */
    readonly setupRunHolder: () => number | null;
    /** The runtime of the config, or `null` when none is selected. */
    readonly selectedRuntime: () => ContainerRuntime | null;
    /** Whether the engine `rt` answers. */
    readonly probeEngine: (rt: ContainerRuntime) => Promise<Result<void, EngineNotReadyError>>;
    /** Whether the Postgres steps of the setup finished: the compose file exists, and no run of the steps stopped before its end. */
    readonly postgresFinished: () => boolean;
    readonly connection: () => SetupConnection;
    /** Whether the step `models` is complete. Real: {@link modelsChosen}. */
    readonly modelsChosen: () => boolean;
    /** The embedder of the config, resolved the same way as the boot resolves it. */
    readonly embedding: () => EmbeddingSetup;
    /** Whether a provider credential file of the proxy exists, and the email of the account of `kind`. */
    readonly providerCredentials: (kind: OAuthAccountKind | undefined) => Promise<ProviderCredentials>;
    readonly postgresSettings: () => PostgresSettings;
    /** Select `rt`. The step reads `refusal` just before its write, and a message stops the write. */
    readonly selectEngine: (rt: ContainerRuntime, refusal: () => string | null) => Promise<Result<void, SetupRefusal | EngineRefusal | ConfigError>>;
    readonly savePostgres: (answered: SetupPostgresRequest) => Promise<Result<PostgresConnection, ConfigError>>;
    readonly provisionStack: (
        rt: ContainerRuntime,
        mode: ConnectionMode,
        conn: PostgresConnection,
        opts: PostgresStackOpts,
    ) => Promise<Result<void, PostgresStepFault>>;
    /** Start the stack when its proxy does not run. The step reads `refusal` just before its first write, and a message stops the write. */
    readonly startProxy: (rt: ContainerRuntime, refusal: () => string | null) => Promise<Result<void, string>>;
    readonly now: () => Date;
};

/** The production {@link SetupServiceOpts}. */
export const DEFAULT_SETUP_SERVICE_OPTS: SetupServiceOpts = {
    setupRunHolder: () => instanceLockHolder(SETUP_RUN_LOCK_KEY),
    selectedRuntime,
    probeEngine: ensureReady,
    postgresFinished: postgresSetupFinished,
    connection: () => {
        const connection = resolveModelConnection();
        return { mode: connection.mode, provider: connection.provider, invalid: connection.configError !== undefined };
    },
    modelsChosen,
    providerCredentials: (kind) => readProviderCredentials(env.cliproxyAuthDir, kind),
    embedding: () => {
        const config = readConfig();
        return resolveEmbedder(config).match(
            (): EmbeddingSetup => ({ mode: config.embedding.mode, ready: true, reason: null, message: null }),
            (error): EmbeddingSetup => ({ mode: config.embedding.mode, ready: false, reason: "not_configured", message: error.message }),
        );
    },
    postgresSettings: () => postgresSettings(),
    selectEngine,
    savePostgres: savePostgresAnswers,
    provisionStack: provisionPostgresStack,
    startProxy: startStoppedProxy,
    now: () => new Date(),
};

/** The step of the Postgres job that failed, and why. */
type JobFault = { readonly step: PostgresStepId; readonly message: string; readonly reason: PostgresJobReason | null };

/** The step `step` that ended at `endedAt`. A pull of images of a known size gives that size. */
function stepDone(step: PostgresStepRunning, endedAt: string): PostgresStepDone {
    const done: PostgresStepDone = { id: step.id, startedAt: step.startedAt, endedAt };
    const bytes = step.progress?.totalBytes;
    return bytes === null || bytes === undefined ? done : { ...done, bytes };
}

/** The setup model of one server process: the gate of the boot, the status reads, and the setup steps. */
export type SetupService = {
    /**
     * The missing setup steps, in the setup order. It writes nothing. An engine selection that runs counts as a missing
     * `engine`. A Postgres job that runs, or a run of the Postgres steps that did not finish, also after a restart of the
     * server, counts as a missing `postgres`: the setup is not complete, and the boot must not start the engine.
     */
    missing(): Promise<SetupStepId[]>;
    /** The last Postgres job of this process, or `null` when none ran. */
    postgresJob(): PostgresJob | null;
    /** The selected engine, and a probe of each engine. */
    engine(): Promise<EngineSetup>;
    postgres(): PostgresSetup;
    connection(): Promise<ConnectionSetup>;
    embedding(): EmbeddingSetup;
    /** True while an engine selection, a Postgres job, or a start of the proxy runs: the engine and the Postgres settings are in use then. */
    busy(): boolean;
    /** The pid of the live `inflexa setup` run, or `null`. */
    setupRun(): number | null;
    /** Select the engine `id`, with the rule of an answered `--runtime`. */
    selectEngine(id: ContainerRuntimeId): Promise<Result<EngineSetup, SetupRefusal | EngineRefusal | ConfigError>>;
    /**
     * Save `answered` and start a Postgres job in the background. The ok value settles when the job ends, with true for
     * a job that succeeded. A refusal starts no job.
     */
    startPostgres(answered: SetupPostgresRequest): Promise<Result<Promise<boolean>, SetupRefusal>>;
    /**
     * Start the stack for the listing of the setup when its proxy does not run. Calls at the same time share one start.
     * `permitted` reads the state of the server, and the start reads it again just before its first write. The err value
     * is the reason for a person.
     */
    startProxy(permitted: () => boolean): Promise<Result<void, string>>;
};

/** Make the setup service of one server process. */
export function createSetupService(opts: SetupServiceOpts = DEFAULT_SETUP_SERVICE_OPTS): SetupService {
    let job: PostgresJob | null = null;
    // True from the first check of a Postgres request to the end of its job. It closes the window of the engine probe,
    // in which `job` does not show the new job yet.
    let postgresBusy = false;
    // True while an engine selection probes and saves. The gate counts `engine` missing then, thus a boot attempt that
    // starts in that window ends in `setup_required` and does not run on the engine that the selection replaces.
    let engineBusy = false;
    // The start of the proxy that runs now. An engine selection, a Postgres job, and a boot attempt wait for its end,
    // because each one works on the same compose project. It has a limit on each engine command, thus the wait ends. A
    // connection change needs no wait: its boot attempt waits here and then writes the compose file of the new mode.
    let proxyStart: Promise<Result<void, string>> | null = null;

    /**
     * The 409 of a write of a setup step while a live `inflexa setup` run holds its marker, or `null`. The route reads the
     * marker before the step starts, and a run can take its marker during the awaits of the step. Thus the step reads it
     * again just before its write.
     */
    function runConflict(): string | null {
        return opts.setupRunHolder() !== null ? SETUP_RUN_CONFLICT : null;
    }

    /** Settles when no start of the proxy runs. */
    async function proxyStartEnded(): Promise<void> {
        await proxyStart?.then(() => undefined);
    }

    /** Why the start of the proxy must not write now, or `null`. */
    function proxyRefusal(permitted: () => boolean): string | null {
        const { mode, invalid } = opts.connection();
        const proxied = mode === "cliproxy" && !invalid;
        // A Postgres job that failed starts no boot attempt, thus the `missing` that `permitted` reads does not show it.
        if (!opts.postgresFinished()) return "The Postgres step of the setup is not complete.";
        if (permitted() && proxied && !engineBusy && !postgresBusy && opts.setupRunHolder() === null) return null;
        return "The setup changed during the listing. List the models again.";
    }

    /** The selected engine when it answers, else `null`. The Postgres job needs it. */
    async function selectedEngineAnswers(): Promise<ContainerRuntime | null> {
        const rt = opts.selectedRuntime();
        if (rt === null) return null;
        return (await opts.probeEngine(rt)).isOk() ? rt : null;
    }

    /**
     * Whether the gate passes the AI connection, and the account of its sign-in. A `models` block that is not valid
     * resolves to the `cliproxy` default with a config error, and it passes: the boot fails on it with
     * `model_connection_invalid`, which names the block. Only a `cliproxy` connection reads the credential directory.
     */
    async function connectionStatus(connection: SetupConnection): Promise<Pick<ConnectionSetup, "ready" | "signIn" | "email">> {
        if (connection.mode === "direct") return { ready: true, signIn: null, email: null };
        const kind = providerKindForSlug(connection.provider);
        const credentials = await opts.providerCredentials(kind);
        return { ready: connection.invalid || credentials.present, signIn: kind ?? null, email: credentials.email };
    }

    async function engine(): Promise<EngineSetup> {
        const selected = opts.selectedRuntime();
        const engines = await Promise.all(
            runtimeIds.map(async (id): Promise<EngineProbe> => {
                const rt = runtimes[id];
                const probe = await opts.probeEngine(rt);
                return probe.match(
                    (): EngineProbe => ({ id, label: rt.label, ready: true, reason: null, message: null }),
                    (error): EngineProbe => ({ id, label: rt.label, ready: false, reason: error.reason, message: error.message }),
                );
            }),
        );
        return { selected: selected?.id ?? null, ready: engines.some((probe) => probe.id === selected?.id && probe.ready), engines };
    }

    function postgres(): PostgresSetup {
        return { provisioned: opts.postgresFinished(), settings: opts.postgresSettings(), job };
    }

    /** Run the Postgres job that `startPostgres` claimed, and keep its state in `job`. */
    async function runPostgres(rt: ContainerRuntime, answered: SetupPostgresRequest): Promise<boolean> {
        const startedAt = opts.now().toISOString();
        const running: Extract<PostgresJob, { state: "running" }> = { state: "running", startedAt, step: null, done: [] };
        job = running;
        const onStep = (id: PostgresStepRunning["id"]): void => {
            const at = opts.now().toISOString();
            if (running.step !== null) running.done.push(stepDone(running.step, at));
            running.step = { id, startedAt: at };
        };
        const finish = (fault: JobFault | null): boolean => {
            const at = opts.now().toISOString();
            const done: PostgresStepDone[] = running.step === null ? running.done : [...running.done, stepDone(running.step, at)];
            if (fault === null) {
                job = { state: "succeeded", startedAt, endedAt: at, done };
                return true;
            }
            // The failed step did not end, thus it is not in `done`.
            job = { state: "failed", startedAt, failedAt: at, failedStep: fault.step, message: fault.message, reason: fault.reason, done: running.done };
            return false;
        };
        try {
            onStep("settings");
            const refused = runConflict();
            if (refused !== null) return finish({ step: "settings", message: refused, reason: null });
            const conn = await opts.savePostgres(answered);
            if (conn.isErr()) return finish({ step: "settings", message: `Could not save the Postgres settings: ${conn.error.type}.`, reason: null });
            const stack = await opts.provisionStack(rt, opts.connection().mode, conn.value, {
                force: false,
                start: true,
                onStep,
                onPullProgress: (progress) => {
                    if (running.step?.id === "images") running.step.progress = progress;
                },
            });
            return finish(stack.isErr() ? stack.error : null);
        } catch (cause) {
            // Each step gives a Result, thus a throw is a fault that nobody expects. The job must not stay `running`.
            getLogger("server").error({ err: cause }, "a Postgres setup job failed");
            return finish({ step: running.step?.id ?? "settings", message: describeCause(cause), reason: null });
        } finally {
            postgresBusy = false;
        }
    }

    return {
        async missing() {
            const missing: SetupStepId[] = [];
            // The marker is read before the first await. A boot sets `starting` and calls the gate in one synchronous
            // step, and `inflexa setup` writes its marker before it reads the phase (claimSetupRun in client/server.ts).
            // Thus a boot and a setup run that start together cannot both miss the other. The other reads would read
            // settings that the run writes, thus the step stands alone.
            if (opts.setupRunHolder() !== null) return ["terminal_setup"];
            await proxyStartEnded();
            // No probe: the boot step `container_engine` probes the selected engine, and starts it on the start request
            // of Inflexa Pro. The gate spawns no engine command.
            if (engineBusy || opts.selectedRuntime() === null) missing.push("engine");
            if (postgresBusy || !opts.postgresFinished()) missing.push("postgres");
            const connection = opts.connection();
            if (!(await connectionStatus(connection)).ready) missing.push("connection");
            if (!opts.modelsChosen()) missing.push("models");
            if (!opts.embedding().ready) missing.push("embedding");
            return missing;
        },
        postgresJob: () => job,
        busy: () => engineBusy || postgresBusy || proxyStart !== null,
        setupRun: () => opts.setupRunHolder(),
        engine,
        embedding: () => opts.embedding(),
        postgres,
        async connection() {
            const connection = opts.connection();
            return { mode: connection.mode, provider: connection.provider, ...(await connectionStatus(connection)) };
        },
        async selectEngine(id) {
            if (postgresBusy) return err({ type: "refused", message: POSTGRES_BUSY });
            if (engineBusy) return err({ type: "refused", message: "An engine selection runs. Wait for its end." });
            engineBusy = true;
            let selected: Result<void, SetupRefusal | EngineRefusal | ConfigError>;
            try {
                await proxyStartEnded();
                selected = await opts.selectEngine(runtimes[id], runConflict);
            } finally {
                engineBusy = false;
            }
            if (selected.isErr()) return err(selected.error);
            return ok(await engine());
        },
        async startPostgres(answered) {
            if (postgresBusy) return err({ type: "refused", message: POSTGRES_BUSY });
            if (engineBusy) return err({ type: "refused", message: "An engine selection runs. Wait for its end." });
            postgresBusy = true;
            let rt: ContainerRuntime | null = null;
            try {
                await proxyStartEnded();
                rt = await selectedEngineAnswers();
            } finally {
                // A probe that throws (a spawn that fails) must not keep the flag: the gate would report `postgres` until a restart.
                if (rt === null) postgresBusy = false;
            }
            if (rt === null) return err({ type: "refused", message: "Select a container engine that answers first." });
            return ok(runPostgres(rt, answered));
        },
        async startProxy(permitted) {
            if (proxyStart !== null) return proxyStart;
            const rt = opts.selectedRuntime();
            if (rt === null) return err("No container engine is selected.");
            const refused = proxyRefusal(permitted);
            if (refused !== null) return err(refused);
            proxyStart = opts
                .startProxy(rt, () => proxyRefusal(permitted))
                // A command that does not spawn throws. The boot attempt that waits for this start must not fail on it.
                .catch((cause: unknown) => err(describeCause(cause)))
                .finally(() => {
                    proxyStart = null;
                });
            return proxyStart;
        },
    };
}

/** How often a server that waits for an `inflexa setup` run reads its marker. */
const SETUP_RUN_POLL_MS = 2_000;

/**
 * Start a boot when an `inflexa setup` run that the last attempt waited for ends. The run removes its marker at its end,
 * and a run that a kill ended leaves a marker of a dead process, which reads as no run. Thus each end of a run, also
 * one with no request of a client, brings the server out of `setup_required`. Gives the stop of the watch.
 */
export function watchSetupRun(
    boot: Pick<ServerBoot<unknown>, "state" | "start">,
    setup: Pick<SetupService, "setupRun">,
    intervalMs: number = SETUP_RUN_POLL_MS,
): () => void {
    return runEvery(
        intervalMs,
        () => {
            const state = boot.state();
            if (state.phase === "setup_required" && state.missing.includes("terminal_setup") && setup.setupRun() === null) void boot.start();
        },
        { unref: true },
    );
}
