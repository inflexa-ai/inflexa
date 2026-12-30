/**
 * The agent catalog: the input through which a host gives the harness its agents, skills, connectors, MCP servers
 * and credentials. The harness owns these types and never reads a file or a database of the host.
 */

import type { AuthProvider, OAuthClientProvider } from "@modelcontextprotocol/client";

import type { AuthContext, Identity, RunFrame, Scope } from "../auth/types.js";
import type { TemplateCatalog } from "./templates.js";

export type AgentRole = "chat" | "planner" | "executor" | "profiler" | "run" | "analogy" | "reporter";

export const AGENT_ROLES: readonly AgentRole[] = ["chat", "planner", "executor", "profiler", "run", "analogy", "reporter"];

/** A role that one agent fills at a time. The executors are many, and a plan chooses one for each step. */
export type SingleAgentRole = Exclude<AgentRole, "executor">;

/** The agent that the host chose for a role, by id. A role with no choice takes its built-in agent. */
export type RoleAssignments = Readonly<Partial<Record<SingleAgentRole, string>>>;

export type BuiltinAgentId = "inflexa" | "planner" | "analyst" | "drug-analyst" | "data-profiler" | "runner" | "analogy" | "reporter";

/** What a user attaches to an agent. A user attaches connectors and MCP servers, never single tools. */
export type AgentAttachments = {
    readonly connectors: readonly string[];
    readonly mcp: readonly string[];
    readonly skills: readonly string[];
};

/** A custom agent. A user can make only an executor. */
export type CustomAgent = AgentAttachments & {
    readonly id: string;
    readonly name: string;
    readonly role: AgentRole;
    readonly description: string;
    readonly prompt: string;
};

/**
 * One entry of a catalog. A built-in entry holds only the changes of the user, because the release owns the base of a
 * built-in agent. A custom entry holds the whole agent.
 */
export type AgentEntry =
    | {
          readonly kind: "builtin";
          readonly id: BuiltinAgentId;
          readonly enabled: boolean;
          readonly add: Partial<AgentAttachments>;
          readonly remove: Partial<AgentAttachments>;
      }
    | { readonly kind: "custom"; readonly enabled: boolean; readonly definition: CustomAgent };

/**
 * The auth of an HTTP server. An `AuthProvider` gives the current access token of the host and runs no flow. An
 * `OAuthClientProvider` lets the SDK refresh and sign in, for a host that owns a browser. Keep the object reference
 * stable across catalog reads for the same sign-in so pooled connections are reused, and replace it on a new sign-in.
 */
export type McpAuth = AuthProvider | OAuthClientProvider;

export type McpTransportConfig =
    | { readonly kind: "stdio"; readonly command: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> }
    | ({
          readonly kind: "http";
          readonly url: string;
          readonly auth?: McpAuth;
      } & (
          | { readonly headers: Readonly<Record<string, string>>; readonly readHeaders?: never }
          | {
                /**
                 * Reads the configured headers before each HTTP request to the MCP endpoint. A rejection prevents the
                 * request. Keep the function reference stable across catalog reads for the same authorization, and
                 * return equal headers until the credential changes.
                 */
                readonly readHeaders: () => Promise<Readonly<Record<string, string>>>;
                readonly headers?: never;
            }
      ));

/** An MCP server, with each credential reference already resolved by the host. */
export type McpServerConfig = {
    readonly name: string;
    readonly transport: McpTransportConfig;
    /** `always` sends each call through the tool-approval gate. */
    readonly approval: "always" | "never";
    /** A scriptable server also gives its tools to `run_script`. It needs `approval: "never"`. */
    readonly scriptable: boolean;
};

/** The settings of one connector. A connector with no settings is enabled, at its default endpoint. */
export type ConnectorSettings = {
    readonly id: string;
    readonly enabled: boolean;
    readonly endpoint?: string;
    /** The credential name of each slot. A slot with no name reads the credential of the same name. */
    readonly credentials?: Readonly<Record<string, string>>;
    /** The tools of the connector that the host turns off, by tool id. The other tools of the connector stay. */
    readonly disabledTools?: readonly string[];
};

export type SkillInfo = {
    readonly name: string;
    /** When to read the skill. The agent reads it, thus it opens with "Read before you". */
    readonly description: string;
    /** The first heading of the body, for a list that a person reads. */
    readonly title?: string;
    /** The group of the skill in a list for a person: `metadata.category`. */
    readonly category?: string;
    /** `metadata.tags`. */
    readonly tags?: readonly string[];
    /** The id of the current version, from a host that keeps versions. A run keeps it and reads that version again. */
    readonly versionId?: string;
    /** The content hash of the current version, from a host that gives one. */
    readonly hash?: string;
};

/** One version of a skill or a template: by its version id, or by its content hash. */
export type VersionRef = { readonly versionId: string } | { readonly hash: string };

/**
 * A reader of skill files. The harness never takes a skills directory. A read with a `VersionRef` gives that version,
 * and nothing when the host does not hold it. A read with no `VersionRef` gives the current version.
 */
export type SkillStore = {
    readonly list: () => Promise<readonly SkillInfo[]>;
    /** The relative paths of the text files of a skill, with `/` separators. Empty for an unknown skill. */
    readonly files: (skill: string, at?: VersionRef) => Promise<readonly string[]>;
    /** The text of one file of a skill, or `undefined` when the skill or the file does not exist. */
    readonly read: (skill: string, path: string, at?: VersionRef) => Promise<string | undefined>;
    /** The size of one file in bytes, or `undefined` when it does not exist. */
    readonly size: (skill: string, path: string, at?: VersionRef) => Promise<number | undefined>;
};

export type AgentCatalog = {
    readonly agents: () => Promise<readonly AgentEntry[]>;
    readonly skills: SkillStore;
    readonly templates?: TemplateCatalog;
    readonly mcpServers: () => Promise<readonly McpServerConfig[]>;
    readonly connectors: () => Promise<readonly ConnectorSettings[]>;
    readonly roles: () => Promise<RoleAssignments>;
    /** The value of a credential, or `undefined` when the host has none. */
    readonly credential: (name: string) => Promise<string | undefined>;
};

/**
 * The catalog of the person of the session in the organization of the session: one person can work in more than one
 * organization, and each organization has its own credentials. `analysisId` names the analysis that the person works in.
 */
export type UserOwner = { readonly kind: "user"; readonly orgId: string; readonly userId: string; readonly analysisId: string };

/** The catalog of the analysis of the session, and of its run for the work inside a run. */
export type AnalysisOwner = { readonly kind: "analysis"; readonly analysisId: string; readonly runId?: string };

/** The catalog of the profile of an index root, which belongs to no analysis and to no person. */
export type IndexRootOwner = { readonly kind: "index_root"; readonly indexRootId: string };

/** The owner of a catalog: one of the levels of the customization. `ownerOf` (`catalog/owner.ts`) selects it. */
export type CatalogOwner = UserOwner | AnalysisOwner | IndexRootOwner;

/** The session of the work that reads a catalog. The owner comes from it, and a host calls its stores under its credential. */
export type CatalogSession = {
    readonly identity: Identity;
    readonly scope: Scope;
    readonly runFrame?: RunFrame;
    readonly auth: AuthContext;
};

/** The catalogs of a host: one catalog for each owner. */
export type AgentCatalogs = {
    readonly for: (owner: CatalogOwner, session: CatalogSession) => AgentCatalog;
};

/** The identity of an agent that a workflow keeps in its input. */
export type AgentIdentity = {
    readonly id: string;
    readonly name: string;
    readonly role: AgentRole;
    readonly prompt: string;
    readonly promptHash: string;
};
