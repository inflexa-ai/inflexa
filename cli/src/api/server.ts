import type { ContainerRuntimeId, EngineApp } from "../lib/container.ts";
import type { PostgresJob, SetupStepId } from "./setup.ts";

/**
 * The version of the wire contract of the HTTP API. Raise it when a route changes the shape of a request or an
 * answer, thus a client and a server of different shapes refuse each other with a clear message. The `v1` segment
 * of each path is a separate, stable name: it does not follow this number.
 */
export const API_VERSION = 10;

/** The phase of the harness runtime boot inside the server. A route that needs the runtime gives 503 `unavailable` until `ready`. */
export type ServerPhase = "setup_required" | "starting" | "ready" | "failed";

/** A {@link ServerBootError} code about the selected container engine. Such an error also names the engine. */
export type EngineBootErrorCode =
    /** The selected engine is not installed. */
    | "engine_not_found"
    /** The socket of the selected engine refuses this user. */
    | "engine_denied"
    /**
     * The selected engine does not run, and the boot did not start it. With an `app`, a start request starts the engine.
     * Without one, the person must start it: a platform other than macOS, or an endpoint that is not the app.
     */
    | "engine_not_running"
    /** The boot started the selected engine, and the start command failed. */
    | "engine_start_failed"
    /** The boot started the selected engine, and the engine did not answer within the limit. */
    | "engine_start_timeout";

/**
 * A {@link ServerBootError} code that names no engine: a provider login that is absent or dead (`sign_in_required`,
 * which `inflexa up` in a terminal fixes), the faults of the other infrastructure,
 * a boot that threw, and the `type` of each harness boot error.
 */
export type OtherBootErrorCode =
    | "sign_in_required"
    /** Each other fault of the containers, the proxy, and the embedder. */
    | "infra_unready"
    /** The boot threw past its own Result channel. */
    | "runtime_boot_failed"
    | "model_connection_invalid"
    | "harness_config_invalid"
    | "embedding_unresolved"
    | "embedding_probe_failed"
    | "embedding_dimension_mismatch"
    | "skills_dir_missing"
    | "refs_dir_invalid"
    | "content_materialize_failed"
    | "proxy_key_missing"
    | "model_api_key_missing"
    | "model_api_key_unusable"
    | "model_unresolved"
    | "model_provider_mismatch"
    | "model_required"
    | "sandbox_engine_unresolved"
    | "postgres_unavailable"
    | "runtime_already_active";

/**
 * The closed list of boot error codes. A GUI writes its own text for each code. Add a code only with a raise of
 * {@link API_VERSION}, because a client of the old list cannot name the new code.
 */
export type BootErrorCode = EngineBootErrorCode | OtherBootErrorCode;

/** Why the boot failed: the code, one actionable message, and the detail lines of the cause. */
export type ServerBootError = (
    | {
          code: EngineBootErrorCode;
          /** The selected engine that the code is about. */
          engine: ContainerRuntimeId;
          /** The app that the boot started, or that a start request starts. `null` when Inflexa cannot start the engine. */
          app: EngineApp | null;
          /** The version of `app`, for a bug report. `null` when `app` is null or its version does not read. */
          version: string | null;
          /** How long the boot waited for the engine from its start command, or `null` when the boot started nothing. */
          waitedMs: number | null;
      }
    | { code: OtherBootErrorCode }
) & {
    /** The text for a terminal and a bug report. Its remedy can name a terminal command. */
    message: string;
    detailLines: string[];
};

/** The model connection that the runtime booted on. */
export type ServerConnection = {
    /** The configured vendor slug (`anthropic`, `openai`, …). */
    provider: string;
    /** `cliproxy` is the owned local proxy. `direct` is an endpoint that the user configured. */
    mode: "cliproxy" | "direct";
    /** The model of the conversation agent at boot. A later model switch does not change it. */
    model: string;
};

/** The fields of {@link ServerState} that do not change with the phase. */
export type ServerIdentity = {
    /** The version of the inflexa package that runs the server. */
    version: string;
    /** A server of a different build can send a different value, thus a client compares it with its own {@link API_VERSION}. */
    apiVersion: number;
    /** When the server process started, as ISO 8601. */
    startedAt: string;
};

/**
 * A step of the boot, in the boot order. `proxy` and `credential` run only in `cliproxy` mode. Each step
 * ends when the next one starts.
 */
export type BootStepId = "container_engine" | "proxy" | "images" | "containers" | "credential" | "embedder" | "runtime";

/** The bytes that the pull of the missing images moved. */
export type BootPullProgress = {
    /** The sum of the moved bytes over the images that the pull moves now. */
    doneBytes: number;
    /** The sum of the image sizes from the registry manifests, or `null` when a size is not known. */
    totalBytes: number | null;
};

/** The step that runs now. Only the step `container_engine` can carry the app that starts, and only the step `images` the byte progress of its pull. */
export type BootStepRunning =
    | {
          /** Every step except `container_engine` and `images`, which have their own variants. */
          id: Exclude<BootStepId, "container_engine" | "images">;
          /** When the step started, as ISO 8601. */
          startedAt: string;
      }
    | {
          /** The probe of the selected engine, and its start on a start request. */
          id: "container_engine";
          /** When the step started, as ISO 8601. */
          startedAt: string;
          /** The app that the boot starts now. Absent while the step only probes the engine. */
          app?: EngineApp;
      }
    | {
          /** The pull of the missing container images. */
          id: "images";
          /** When the step started, as ISO 8601. */
          startedAt: string;
          /**
           * Present from the start of a pull, with 0 bytes and a `null` total. A `compose pull` moves no figure: it keeps 0,
           * or the last figure of an engine pull that fell back to it. Absent when no image is missing.
           */
          progress?: BootPullProgress;
      };

/** A step of the attempt that ended. */
export type BootStepDone = {
    /** The step that ended. */
    id: BootStepId;
    /** When the step started, as ISO 8601. */
    startedAt: string;
    /** When the step ended, as ISO 8601. */
    endedAt: string;
};

/** The progress of the boot attempt that runs now. */
export type BootProgress = {
    /** When the attempt started, as ISO 8601. */
    attemptStartedAt: string;
    /** The step that runs now, or `null` before the first step starts. */
    step: BootStepRunning | null;
    /** Each step of the attempt that ended, in the boot order. */
    done: BootStepDone[];
};

/** The part of {@link ServerState} that the boot holder owns: the phase of the boot, and its progress. */
export type ServerBootState = ServerIdentity &
    (
        | {
              /** A setup step that the boot needs is missing, thus no boot step ran. A setup route, or `POST /api/v1/server/boot`, starts a new attempt. */
              phase: "setup_required";
              /** Each missing step, in the setup order. Not empty. */
              missing: SetupStepId[];
              /** The last Postgres job of this server process, or `null` when none ran. */
              postgresJob: PostgresJob | null;
          }
        | {
              /** The boot runs: the first attempt, or a new one after `setup_required` or `failed`. */
              phase: "starting";
              /** The progress of the attempt that runs now. */
              boot: BootProgress;
          }
        | {
              /** The runtime booted. */
              phase: "ready";
              /** The model connection that the runtime booted on. */
              connection: ServerConnection;
          }
        | {
              /** The last attempt failed. A new `POST /api/v1/server/boot` starts another. */
              phase: "failed";
              /** Why the attempt failed, with the remedy. */
              bootError: ServerBootError;
              /** When the failed attempt started, as ISO 8601. */
              attemptStartedAt: string;
              /** When the attempt failed, as ISO 8601. */
              failedAt: string;
              /** The step that ran at the fault, or `null` for a fault before the first step. */
              failedStep: BootStepId | null;
          }
    );

/** The body of `POST /api/v1/server/boot`. A request with no body is `{}`. */
export type BootRequest = {
    /**
     * Start the selected engine when it does not run and Inflexa can start it. Only Inflexa Pro sends it. A request that
     * comes while an attempt runs joins that attempt, and does not start the engine.
     */
    startEngine?: boolean;
};

/** The body of `GET /api/v1/server`. */
export type ServerState = (
    | Extract<ServerBootState, { phase: "ready" }>
    | (Exclude<ServerBootState, { phase: "ready" }> & {
          /**
           * True while a setup step of the server runs, from its first check to its last write: an engine selection until it
           * saves the engine, a Postgres job until the job ends, and a start of the proxy for the listing of the models.
           * `inflexa setup` does not start then, because the step writes the settings and the compose file that the run
           * writes. A server in `ready` runs no setup step.
           */
          setupBusy: boolean;
      })
) & {
    /** The mode of a stop in progress, kept until the process exits, or `null` while no client asked for a stop. */
    stopping: ShutdownMode | null;
};

/** The `details` of the 503 `unavailable` body of a route that needs the runtime. */
export type RuntimeUnavailableDetails = {
    /** The boot phase that makes the runtime unavailable: `setup_required`, `starting`, or `failed`. */
    phase: ServerPhase;
    /** The step that runs now (`starting`), the step that failed (`failed`), or `null` (`setup_required`, or no step). */
    step: BootStepId | null;
};

/** The build channel of a server. A dev server and a production server use different ports and files. */
export type ServerChannel = "development" | "production";

/**
 * How a binary reached the machine. The answer decides what an upgrade is permitted to do: only `installer` owns
 * the file it runs from, so only `installer` may replace that file. `installChannel` of `modules/update/channel.ts`
 * reads it from the path.
 */
export const INSTALL_CHANNELS = [
    /** `install.sh` or `install.ps1` put the binary in place, so nothing else tracks the file. */
    "installer",
    /** Under a Homebrew Cellar. The formula owns the file, and `brew upgrade` is the only correct writer. */
    "homebrew",
    /** Inside a `node_modules` tree, delivered by the `@inflexa-ai/inflexa` wrapper. npm owns the file. */
    "npm",
    /** `bun run dev`, a test process, or any run that is not the compiled binary. There is no file to replace. */
    "source",
] as const;

/** One of {@link INSTALL_CHANNELS}. */
export type InstallChannel = (typeof INSTALL_CHANNELS)[number];

/** The executable of a process of inflexa, and how it reached the machine. */
export type BinaryInstall = {
    /** `process.execPath`: the compiled binary, or `bun` for a run from source. */
    path: string;
    channel: InstallChannel;
};

/**
 * The discovery file of a running server (`<default data root>/server.json`, `server.dev.json` in the dev
 * channel). The server writes it with mode 0600 after it binds its port, and removes it at its stop. A client
 * reads it to find the server and its bearer token.
 */
export type ServerDiscovery = {
    pid: number;
    port: number;
    /** The bearer token that each request under `/api/` must send. */
    token: string;
    version: string;
    apiVersion: number;
    /** When the server process started, as ISO 8601. */
    startedAt: string;
    channel: ServerChannel;
    /** The stable machine id of the server (`machineId` of `lib/lock.ts`). It tells a server of a different host on a shared data folder. `null` in a file that does not say. */
    machine: string | null;
    /** The host name of the machine of the server, for a message only. `null` in a file that does not say. */
    host: string | null;
    /** The start token of the server process (`processStartToken` of `lib/lock.ts`). `null` when it is not known. */
    processStart: string | null;
    /** The binary of the server. `null` in a file of an older server, which does not say. */
    install: BinaryInstall | null;
};

/** How long a `drain` stop waits for the running chat turns before it aborts them. */
export const SHUTDOWN_DRAIN_LIMIT_MS = 60_000;

/**
 * How `POST /api/v1/server/shutdown` stops the server. `now` aborts each running chat turn at once. `drain`
 * waits up to 60 s for the running chat turns, then aborts the rest. A run is a durable workflow in both
 * modes: it continues at the next start of a server.
 */
export type ShutdownMode = "now" | "drain";

/** The body of `POST /api/v1/server/shutdown`. */
export type ShutdownRequest = {
    mode: ShutdownMode;
};

/** The 202 body of `POST /api/v1/server/shutdown`. A second request while a stop runs gives the mode of the first. */
export type ShutdownAccepted = {
    mode: ShutdownMode;
    /** The chat turns that ran when the stop started. */
    activeTurns: number;
};

/** The durable work of the server, from the run ledger and the profile ledger. */
export type DurableWork =
    /** Each run and data profile whose workflow is live. */
    | { state: "counted"; runs: number; profiles: number }
    /** The runtime is not ready, thus no workflow runs in this server. */
    | { state: "no_runtime" }
    /** The ledger read failed: the count is not known. */
    | { state: "unreadable" };

/** The body of `GET /api/v1/server/activity`: the work that a stop of the server interrupts. */
export type ServerActivity = {
    /** The mode of the stop in progress, or `null` while the server runs. */
    stopping: ShutdownMode | null;
    /** The chat turns that run now. */
    turns: number;
    /** The analyses whose inputs a profile drive stages now, before its workflow starts. */
    profileDrives: number;
    durable: DurableWork;
};
