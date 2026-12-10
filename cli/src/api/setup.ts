import type { ApiError } from "./common.ts";
import type { ContainerRuntimeId, EngineFault } from "../lib/container.ts";
import type { CredentialScheme } from "../lib/credential.ts";
import type { LicenseState } from "./license.ts";
import type { MachineSandboxReadiness, PostgresSettings } from "./machine.ts";
import type { BootPullProgress } from "./server.ts";

/** A setup step that the boot needs, in the setup order. */
export type SetupStepId =
    /**
     * An `inflexa setup` run on this machine holds the settings that the boot reads. No action of a client ends the
     * step: the server boots when that run ends.
     */
    "terminal_setup" | "engine" | "postgres" | "connection" | "models" | "embedding";

/** One container engine that inflexa supports, and whether it answers now. */
export type EngineProbe = {
    id: ContainerRuntimeId;
    label: string;
    /** True when the engine answers. */
    ready: boolean;
    /** Why the engine does not answer, for the GUI to put in its own words, or `null` when it answers. */
    reason: EngineFault | null;
    /** The same fault for the TUI and the CLI, with a remedy that can name a terminal command. A GUI does not show it. */
    message: string | null;
};

/** The `details` of the 409 `conflict` of `PUT /api/v1/setup/engine` for an engine that setup refuses. */
export type EngineConflict = {
    /**
     * Why setup refuses the engine, for the GUI to put in its own words: the engine does not answer, or it answers but
     * cannot run the sandbox (`sandbox_unsupported`: rootless Docker, userns-remap).
     */
    reason: EngineFault | "sandbox_unsupported";
};

/** The container engine of the setup. The body of `PUT /api/v1/setup/engine`, and a part of `GET /api/v1/setup`. */
export type EngineSetup = {
    /** The runtime of the config, or `null` when none is selected. */
    selected: ContainerRuntimeId | null;
    /** True when `selected` is not `null` and its engine answers. */
    ready: boolean;
    /** Each engine that inflexa supports, in the registry order. */
    engines: EngineProbe[];
};

/** A step of the Postgres job, in the job order. */
export type PostgresStepId = "settings" | "compose_file" | "images" | "containers" | "database";

/** The step of the Postgres job that runs now. */
export type PostgresStepRunning = {
    id: PostgresStepId;
    /** When the step started, as ISO 8601. */
    startedAt: string;
    /** Only the step `images` gives it, from the start of its pull, as the boot step `images` does. */
    progress?: BootPullProgress;
};

/** A step of the Postgres job that ended. */
export type PostgresStepDone = {
    id: PostgresStepId;
    /** When the step started, as ISO 8601. */
    startedAt: string;
    /** When the step ended, as ISO 8601. */
    endedAt: string;
    /** Only the step `images` gives it, when it pulled images of a known size: the sum of their sizes. */
    bytes?: number;
};

/** The Postgres job of `POST /api/v1/setup/postgres`. A server process keeps its last job in memory. */
export type PostgresJob =
    | { state: "running"; startedAt: string; step: PostgresStepRunning | null; done: PostgresStepDone[] }
    | { state: "succeeded"; startedAt: string; endedAt: string; done: PostgresStepDone[] }
    | {
          state: "failed";
          startedAt: string;
          failedAt: string;
          failedStep: PostgresStepId | null;
          message: string;
          /** The cause of the failure, for the GUI to put in its own words, or `null` when the cause is not one of these. */
          reason: PostgresJobReason | null;
          done: PostgresStepDone[];
      };

/** A known cause of a failed Postgres job. `port_in_use`: a different program holds the Postgres port of the settings. */
export type PostgresJobReason = { type: "port_in_use"; port: number };

/** The Postgres stack of the setup. The 202 body of `POST /api/v1/setup/postgres`, and a part of `GET /api/v1/setup`. */
export type PostgresSetup = {
    /** True when the Postgres steps finished: the compose file exists, and no run of the steps stopped before its end. */
    provisioned: boolean;
    /** The resolved Postgres connection. The password never leaves the server. */
    settings: PostgresSettings;
    /** The Postgres job of this server process, or `null` when none ran. */
    job: PostgresJob | null;
};

/** The AI connection of the setup. */
export type ConnectionSetup = {
    mode: "cliproxy" | "direct";
    /** The configured vendor slug. */
    provider: string;
    /** `cliproxy`: a provider credential file exists. `direct`: always true, because the boot reports a bad direct connection. */
    ready: boolean;
    /** The account kind of a `cliproxy` connection, or `null` for a `direct` connection or a vendor slug of no sign-in. */
    signIn: ConnectionSignInBody["provider"] | null;
    /** The email of the account of a sign-in, when the credential of the provider names one, else `null`. */
    email: string | null;
};

/** One account kind of `POST /api/v1/setup/connection/sign-in`. */
export type SignInProvider = {
    /** The `provider` of the sign-in body. */
    id: ConnectionSignInBody["provider"];
    /** The display name of the account kind. */
    label: string;
    /** The kind of account at the vendor, for example "Anthropic account". */
    account: string;
};

/** The embedder of the setup. A client sets it with `PATCH /api/v1/settings`. */
export type EmbeddingSetup = {
    /** The `embedding.mode` of the config. A fresh config has `off`. */
    mode: "local" | "api-key" | "off";
    /** True when the embedder resolves from the config. */
    ready: boolean;
    /** `not_configured` when the embedder does not resolve, for the GUI to put in its own words, or `null`. */
    reason: "not_configured" | null;
    /** The same fault for the TUI and the CLI, with a remedy that can name a terminal command. A GUI does not show it. */
    message: string | null;
};

/** The body of `GET /api/v1/setup`: the setup status of each dependency. */
export type SetupStatus = {
    engine: EngineSetup;
    postgres: PostgresSetup;
    connection: ConnectionSetup;
    embedding: EmbeddingSetup;
    /** Each account kind of the provider sign-in, in the order of the setup choice. */
    signInProviders: SignInProvider[];
    /** The body of `GET /api/v1/sandbox`. */
    images: MachineSandboxReadiness;
    /** The state of the license gate, or `null` before the first activation of this server. */
    license: LicenseState | null;
};

/** The body of `PUT /api/v1/setup/engine`. */
export type SetupEngineRequest = {
    runtime: ContainerRuntimeId;
};

/** The body of `POST /api/v1/setup/postgres`. An absent field keeps its current value. */
export type SetupPostgresRequest = {
    host?: string;
    port?: number;
    database?: string;
    user?: string;
    password?: string;
};

/**
 * The credential of a direct connection. A `key` goes into the credential store of the server, and no answer or log
 * gives it back. An absent `scheme` of a key is `x-api-key` for the `anthropic` protocol, else `bearer`. A `command`
 * prints a token each time the server needs one.
 */
export type DirectCredentialBody =
    | { kind: "key"; key: string; scheme?: CredentialScheme }
    | { kind: "command"; command: string; scheme: CredentialScheme; format?: "raw" | "exec-credential"; ttlMs?: number };

/** The body of `PUT /api/v1/setup/connection`: a direct connection, written only after its probes pass. */
export type DirectConnectionBody = {
    /** The vendor slug (`anthropic`, `openai`, …). */
    provider: string;
    /** The `/v1`-terminated root of the endpoint. */
    baseURL: string;
    /** Absent: implied from the provider and the endpoint. */
    protocol?: "anthropic" | "openai" | "openai-compatible";
    /**
     * The model that the server pings before the write. On a new endpoint it pins each agent. On the endpoint of the
     * saved connection it pins only an agent with no pin, and `PUT /api/v1/agents/:role` changes the model of one agent.
     * Absent: the listing of the endpoint and a ping of its first model prove the credential, and a new endpoint leaves
     * each agent with no choice, thus the setup step `models` is missing. When they prove nothing, the answer is a 400
     * whose `fieldErrors` names `model`.
     */
    model?: string;
    credential: DirectCredentialBody;
};

/**
 * The body of `POST /api/v1/setup/connection/models`: a direct connection before its write. The answer is the
 * `ModelList` of `GET /api/v1/models`, and the route writes nothing.
 */
export type ConnectionModelsBody = Omit<DirectConnectionBody, "model">;

/** The body of `POST /api/v1/setup/connection/sign-in`: the account kind of CLIProxyAPI to sign in to. */
export type ConnectionSignInBody = { provider: "claude" | "openai" };

/**
 * One frame of the SSE answer of `POST /api/v1/setup/connection/sign-in`: `authorize` first, the outcome last. The
 * callback waits on a loopback port of the machine of the server. A browser on a different computer cannot reach it,
 * thus the client sends the URL that the browser failed to load to `POST /api/v1/setup/connection/sign-in/callback`.
 */
export type ConnectionSignInFrame =
    | { type: "authorize"; url: string; callbackUrl: string }
    | {
          type: "signed_in";
          /** True when a `ready` server restarts to apply the change. The client then waits on `GET /api/v1/server`. */
          restarting: boolean;
      }
    | { type: "failed"; error: ApiError };

/** The answer of `PUT /api/v1/setup/connection`. */
export type ConnectionWritten = {
    connection: ConnectionSetup;
    /** True when a `ready` server restarts to apply the change. The client then waits on `GET /api/v1/server`. */
    restarting: boolean;
};

/** The body of `POST /api/v1/setup/connection/sign-in/callback`: the callback URL from the address bar of the browser. */
export type ConnectionCallbackBody = { url: string };
