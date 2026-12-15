import type { AGENT_EFFORTS, Config } from "../lib/config.ts";
import type { ContainerRuntimeId } from "../lib/container.ts";
import type { SandboxImageReadiness, StoreContentState } from "./runs.ts";

/** One agent role of the runtime. The same closed set as `models.agents` of the config. */
export type AgentName = "conversation" | "sandbox" | "observer";

/** A reasoning effort an agent can run at: one rung of `AGENT_EFFORTS`. */
export type AgentEffort = (typeof AGENT_EFFORTS)[number];

/** What one agent runs: its model and its reasoning effort. */
export type AgentSelection = {
    model: string;
    effort: AgentEffort;
};

/**
 * The saved model choice of one agent. `model: null` is Auto: a chat agent runs the model that the proxy elects, and the
 * observer runs the small model of the provider, else the chat model. Only an agent whose {@link AgentView.auto} is true
 * takes Auto.
 */
export type SavedModel = { model: string | null };

/** One agent of `GET /api/v1/agents`. */
export type AgentView = {
    role: AgentName;
    /** The choice in the config, also before the boot, or `null` when nobody made one. The setup step `models` waits for it. */
    saved: SavedModel | null;
    /** The effort in the config, or the default of the role. */
    effort: AgentEffort;
    /** The selection that the live runtime runs now, or `null` until the runtime boots. An Auto agent shows the elected model. */
    current: AgentSelection | null;
    /** A saved selection that waits for the agent work in flight to settle, or `null`. */
    pending: AgentSelection | null;
    /** True when the agent can take Auto: the connection is the proxy. */
    auto: boolean;
};

/** The body of `GET /api/v1/agents`, in the order of the agent set. */
export type AgentList = {
    agents: AgentView[];
    /** True when an agent can take Auto: the configured connection is the proxy. */
    auto: boolean;
};

/** The body of `PUT /api/v1/agents/:role`. The server validates a model id against the connection first. */
export type PutAgentRequest = SavedModel & { effort: AgentEffort };

/**
 * The body of `PUT /api/v1/agents/:role`: the agent after the save, if the switch applied now or is `scheduled`, and the
 * warning for a chat model whose context window is too small, or `null`. A scheduled choice waits for the agent work when
 * `agent.pending` holds it, else for the next boot.
 */
export type PutAgentResponse = {
    agent: AgentView;
    status: "applied" | "scheduled";
    contextWarning: string | null;
};

/** One model of the connection, with the efforts that it takes and its release date. */
export type ListedModelView = {
    id: string;
    efforts: AgentEffort[];
    /** The release date as an ISO 8601 string, or `null` when the source of the listing gives no usable date. */
    releasedAt: string | null;
};

/**
 * The body of `GET /api/v1/models` and of `POST /api/v1/setup/connection/models`. A listing that failed is `models: null` with `reason`, a clause for a person,
 * and the client offers a free-text id.
 */
export type ModelList =
    | { models: ListedModelView[] }
    | {
          models: null;
          reason: string;
          /** The request to the endpoint that failed, or `null` when the listing failed before its request. */
          request: ListingRequest | null;
      };

/** One request of a listing to the model endpoint. */
export type ListingRequest = {
    method: "GET";
    /** The path of the URL, with no query. */
    path: string;
    /** The HTTP status of the answer, or `null` when no answer came. */
    status: number | null;
};

/** The body of `GET /api/v1/me`: the identity of the stored session of the server user. */
export type MeView =
    | {
          signedIn: true;
          name?: string;
          email?: string;
          /** The `picture` claim of the ID token: an `https:` URL. */
          picture?: string;
          /** The `sub` claim of the ID token. */
          subject?: string;
          /** False when the stored ID token does not decode. The session still exists. */
          claimsDecoded: boolean;
          /** When the access token expires, as ISO 8601. An expired token renews at the next use. */
          expiresAt: string;
      }
    | {
          signedIn: false;
          /** Why no identity is available, with the remedy. */
          error: string;
      };

/**
 * The resolved Postgres connection of the server. Each field has a value: an unset field shows its default.
 * The password never leaves the server.
 */
export type PostgresSettings = {
    host: string;
    port: number;
    database: string;
    user: string;
    /** Whether the config holds a password. When it holds none, the connection uses the default password. */
    passwordSet: boolean;
};

/** The embedding backend of the config: the `embedding` key whole, with no api key. The api key never leaves the server. */
export type EmbeddingSettings = Omit<Config["embedding"], "apiKey"> & {
    /** Whether the config holds an api key. */
    apiKeySet: boolean;
};

/** The server keys of the config that a client can change. The client keys (`theme`, `keybinds`, `leaderTimeout`) stay in the client. */
export type ServerSettingsValues = {
    telemetry: boolean;
    /** The container runtime, or `null` until the first command that needs one picks a ready runtime. */
    runtime: ContainerRuntimeId | null;
    postgres: PostgresSettings;
    embedding: EmbeddingSettings;
};

/** The Postgres connection of a {@link SettingsPatch}. */
export type PostgresSettingsPatch = Omit<PostgresSettings, "passwordSet"> & {
    /** A new password. When absent, the config keeps the password that it holds. */
    password?: string;
};

/** The embedding block of a {@link SettingsPatch}. An `api-key` block with no `apiKey` keeps the api key that the config holds. */
export type EmbeddingSettingsPatch = Config["embedding"];

/** The defaults that the embedding choices of a settings screen fill in. */
export type EmbeddingDefaults = {
    /** The base URL of an `api-key` backend that names none. */
    apiBaseUrl: string;
    /** The vector width of an `api-key` backend that names none. */
    apiDimensions: number;
    /** The vector width of the built-in local model. */
    localDimensions: number;
    /** The path of the built-in local model on the server machine. */
    builtinModelPath: string;
    /** The display name of the built-in local model. */
    builtinModelName: string;
    /** The publisher of the built-in local model. */
    builtinModelPublisher: string;
    /** The size of the file of the built-in local model on disk, or `null` when the file is not installed. */
    builtinModelBytes: number | null;
};

/**
 * The body of `GET` and `PATCH /api/v1/settings`. A change applies at the next boot of the runtime: a patch starts a boot
 * attempt in `setup_required` and in `failed`, and `POST /api/v1/server/restart` applies a change after `ready`.
 */
export type ServerSettings = ServerSettingsValues & {
    embeddingDefaults: EmbeddingDefaults;
    /** The absolute path of the data root of Inflexa on the server machine. A `PATCH` cannot change it. */
    dataDir: string;
    /** The absolute path of the log file of a background server of this build channel. A `PATCH` cannot change it. */
    serverLogPath: string;
};

/** The body of `PATCH /api/v1/settings`: the keys to replace. An `embedding` value replaces the block whole. */
export type SettingsPatch = Partial<
    Omit<ServerSettingsValues, "postgres" | "embedding"> & { postgres: PostgresSettingsPatch; embedding: EmbeddingSettingsPatch }
>;

/** The request header that carries the api key of `GET /api/v1/embedding-models`. A key in the query string would land in each log of the URL. */
export const EMBEDDING_API_KEY_HEADER = "Inflexa-Embedding-Api-Key";

/** The body of `GET /api/v1/embedding-models`: the ids of the endpoint, or why the listing failed. */
export type EmbeddingModelList = { models: string[] } | { models: null; reason: string };

/** The body of `GET /api/v1/sandbox`: the parts of the sandbox readiness that do not depend on an analysis. */
export type MachineSandboxReadiness = {
    image: SandboxImageReadiness;
    store: StoreContentState;
    /** True when the catalog farm exists. It equals `farm.catalogPresent` of `GET {A}/sandbox-readiness`. */
    catalogFarmPresent: boolean;
    /** The download size of each part from its registry manifest, or `null` until it is known or when the registry does not answer. */
    downloadBytes: SandboxDownloadBytes;
};

/** The download size of the sandbox image and of the package store, in bytes. */
export type SandboxDownloadBytes = {
    image: number | null;
    store: number | null;
};

/**
 * The body of `POST /api/v1/open-directory`. The body names a target, never a path or URL that the
 * server opens outside a jail: the `workspace` path is jailed to the workspace of the analysis, and
 * the `source` reference is accepted only for a source of that project. A folder source reveals its path, and a
 * file source the folder that holds it.
 */
export type OpenFolderBody =
    | { target: "data_dir" }
    | { target: "output_dir"; analysisId: string }
    | { target: "workspace"; analysisId: string; path: string }
    | { target: "source"; projectId: string; sourceId: string }
    | { target: "logs_dir" }
    | { target: "reference_store" }
    | { target: "package_store" };

/** The answer of `POST /api/v1/open-directory`. `opened` is true when the server started the opener of the OS. */
export type OpenFolderResult = { opened: boolean };
