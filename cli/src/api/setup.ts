import type { ContainerRuntimeId, EngineFault } from "../lib/container.ts";
import type { LicenseState } from "./license.ts";
import type { MachineSandboxReadiness, PostgresSettings } from "./machine.ts";
import type { BootPullProgress } from "./server.ts";

/** A setup step that the boot needs, in the setup order. */
export type SetupStepId = "engine" | "postgres" | "connection" | "embedding";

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
    /** Only the step `images` gives it, while the engine API reports bytes. */
    progress?: BootPullProgress;
};

/** A step of the Postgres job that ended. */
export type PostgresStepDone = {
    id: PostgresStepId;
    /** When the step started, as ISO 8601. */
    startedAt: string;
    /** When the step ended, as ISO 8601. */
    endedAt: string;
};

/** The Postgres job of `POST /api/v1/setup/postgres`. A server process keeps its last job in memory. */
export type PostgresJob =
    | { state: "running"; startedAt: string; step: PostgresStepRunning | null; done: PostgresStepDone[] }
    | { state: "succeeded"; startedAt: string; endedAt: string; done: PostgresStepDone[] }
    | { state: "failed"; startedAt: string; failedAt: string; failedStep: PostgresStepId | null; message: string; done: PostgresStepDone[] };

/** The Postgres stack of the setup. The 202 body of `POST /api/v1/setup/postgres`, and a part of `GET /api/v1/setup`. */
export type PostgresSetup = {
    /** True when the compose file of the stack exists. */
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
