// The wire types of the customization routes: agents, skills, connectors, credentials, and MCP servers.

import type { ApiError } from "./common.ts";
import type { AgentName } from "./machine.ts";

/** The three kinds of thing that a user attaches to an agent. */
export const ATTACHMENT_KINDS = ["connector", "mcp", "skill"] as const;

/** One kind of attachment: a connector, an MCP server, or a skill. */
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/** The connectors, the MCP servers, and the skills of an agent. */
export type AttachmentsView = {
    connectors: string[];
    mcp: string[];
    skills: string[];
};

/** Why an agent, or one of its references, does not resolve. */
export type AgentGapView = {
    /** A stable code, for example `unknown_skill` or `invalid_yaml`. */
    reason: string;
    /** The reference that did not resolve, when the gap names one. */
    reference?: string;
    /** One line for a person. */
    message: string;
};

/** One agent of the list: a built-in agent, a custom agent, or a draft. */
export type AgentView = {
    id: string;
    name: string;
    kind: "builtin" | "custom";
    /** True for a custom agent file that does not resolve. A draft never reaches the harness. */
    draft: boolean;
    role: string;
    description: string;
    enabled: boolean;
    /** False for a built-in agent that must stay on. */
    canDisable: boolean;
    /** True for the agent that fills its role now. Each enabled executor is active, because a plan chooses among them. */
    active: boolean;
    /** The attachments that the agent gets: the defaults with the change of the user, or the lists of the file. */
    attachments: AttachmentsView;
    /** The release defaults of a built-in agent. Absent for a custom agent. */
    defaults?: AttachmentsView;
    /** The change of the user to a built-in agent, as a difference from the defaults. Absent for a custom agent. */
    change?: { add: AttachmentsView; remove: AttachmentsView };
    /** The file of a custom agent or a draft. */
    path?: string;
    /** The last change to the file of a custom agent or a draft, as an ISO 8601 time. Absent for a built-in agent. */
    modifiedAt?: string;
    /** The built-in agent that a custom agent is a clone of. Absent for an agent that no clone made. */
    clonedFrom?: string;
    /** The model role whose model the agent runs on, from the role of the agent. */
    modelRole: AgentName;
    gaps: AgentGapView[];
};

/**
 * One agent with its prompt body: the part that a custom agent of the role can change. The harness adds the parts that
 * each agent of the role shares. `prompt` is `null` for a draft with no body.
 */
export type AgentDetail = AgentView & {
    prompt: string | null;
    /** The digest of the bytes of the file of the agent, for the `baseDigest` of a change. Absent for a built-in agent, which has no file. */
    digest?: string;
};

/** A role that one agent fills at a time, and the agent that fills it. */
export type RoleView = {
    role: string;
    /** The agent that fills the role now. `null` when the role is off, for example an analogy agent that the user turned off. */
    activeAgentId: string | null;
    /** The agent that the user chose. Absent when the role keeps its built-in agent. */
    chosenAgentId?: string;
    builtinAgentId: string;
    gaps: AgentGapView[];
};

/** The body of `GET /api/v1/catalog/agents`: the built-in agents first, then each custom agent and draft, and the roles. */
export type AgentList = {
    agents: AgentView[];
    roles: RoleView[];
};

/** The body of `PUT /api/v1/catalog/roles/:role`. The built-in agent of the role clears the choice. */
export type ChooseRoleAgentRequest = {
    agentId: string;
};

/** The body of `POST /api/v1/catalog/agents/:id/clone`. */
export type CloneAgentRequest = {
    newId: string;
    /** The description of the new agent. Absent: the description of the source. */
    description?: string;
};

/** The body of `POST /api/v1/catalog/agents/import`, on the machine of the server. */
export type ImportAgentRequest = {
    /** Absolute, or relative to the workspace of `analysis`. */
    path: string;
    /** The role of the new agent. Absent: `executor`. */
    role?: string;
    /** The analysis, by id or name, whose workspace holds a relative `path`. */
    analysis?: string;
    /** Overwrite a custom agent of the same id. A built-in agent stays refused. */
    replace?: boolean;
};

/** One agent file in the agent directory of another harness. */
export type FoundAgentView = {
    /** The id that an import gives the agent. */
    id: string;
    description: string;
    /** The harness of the directory, for example `Claude Code`. */
    source: string;
    path: string;
    /** The reason that an import refuses the file, for example an id that an agent already has. */
    conflict?: string;
};

/** An agent file that does not convert. */
export type FoundAgentProblemView = {
    path: string;
    message: string;
};

/** The body of `GET /api/v1/catalog/agents/found`. */
export type FoundAgentList = {
    agents: FoundAgentView[];
    problems: FoundAgentProblemView[];
};

/** One attachment that a `PATCH` adds or removes. */
export type AttachmentChange = {
    kind: AttachmentKind;
    name: string;
};

/**
 * The body of `PATCH /api/v1/catalog/agents/:id`. Each field is optional, and the server applies `enabled`, then
 * `description` and `prompt`, then `attach`, then `detach`. A body with a `description` or a `prompt` for a built-in agent
 * is refused, because a built-in agent is read-only.
 */
export type PatchAgentRequest = {
    enabled?: boolean;
    attach?: AttachmentChange;
    detach?: AttachmentChange;
    /** The description of a custom agent. The planner reads the description of an executor to assign the steps. */
    description?: string;
    /** The prompt body of a custom agent. */
    prompt?: string;
    /** A file that holds the prompt body, in place of `prompt`. Absolute, or relative to the workspace of `analysis`. */
    promptPath?: string;
    /** The analysis, by id or name, whose workspace holds a relative `promptPath`. */
    analysis?: string;
    /** The digest of the agent that a `description` or a prompt builds on. Required with them, and 409 `stale_revision` when it is not the file on the disk. */
    baseDigest?: string;
};

/** The body of a `POST /api/v1/catalog/agents/import` response. */
export type ImportAgentResponse = AgentDetail & {
    /** The copy of the file that a `replace` overwrote. An import of this path with `replace` restores it. */
    previous?: string;
};

/** The body of `POST /api/v1/catalog/agents/:id/export`: the file to write, on the machine of the server. */
export type ExportAgentRequest = {
    /** Absolute, or relative to the workspace of `analysis`. */
    path: string;
    /** The analysis, by id or name, whose workspace holds a relative `path`. */
    analysis?: string;
    /** Overwrite the file if it exists. */
    replace?: boolean;
};

/** The body of a `POST /api/v1/catalog/agents/:id/export` response: the file that holds the copy. */
export type ExportAgentResponse = {
    path: string;
};

/** The body of `GET /api/v1/catalog/agents/:id/file`: the text of the file of a custom agent or a draft, as it is on disk. */
export type AgentFileView = {
    id: string;
    path: string;
    content: string;
    /** The digest of the bytes of the file. A save of the file names it as its `baseDigest`. */
    digest: string;
};

/**
 * The body of `PUT /api/v1/catalog/agents/:id/file`. The server writes `content` as the file of the agent, and makes
 * the file when the id has none. A file that does not resolve stays as a draft with its gaps. A built-in id is refused.
 */
export type PutAgentFileRequest = {
    content: string;
    /** The digest that the change builds on, `null` for a new file. 409 `stale_revision` when it is not the file on the disk. */
    baseDigest: string | null;
};

/** The body of a `DELETE /api/v1/catalog/agents/:id` response. */
export type DeleteAgentResponse = {
    deleted: true;
};

/** One skill: a built-in skill, a custom skill, or a skill that `skill find` found in a directory. */
export type SkillView = {
    name: string;
    /** When the agent reads the skill. It opens with "Read before you". */
    description: string;
    /** The first heading of the skill, for a person. */
    title?: string;
    /** The group of the skill: `metadata.category`. */
    category?: string;
    tags: string[];
    kind: "builtin" | "custom" | "found";
    directory: string;
    /** The last change to the `SKILL.md`, as an ISO 8601 time. Absent when the file cannot be read. */
    modifiedAt?: string;
    /** For a found skill: the reason that an import refuses it, for example a name that a skill already has. */
    conflict?: string;
};

/** The body of `GET /api/v1/skills/:name`: one skill with the text of its `SKILL.md` and the paths of its other files. */
export type SkillDetail = SkillView & {
    body: string;
    files: string[];
};

/** A skill directory that is not a skill, or a custom skill that the store leaves out. */
export type SkillProblemView = {
    directory: string;
    kind: "builtin" | "custom" | "found";
    message: string;
};

/** The body of `GET /api/v1/skills`, of `GET /api/v1/skills?dir=<dir>`, and of `GET /api/v1/skills/found`. */
export type SkillList = {
    skills: SkillView[];
    problems: SkillProblemView[];
};

/** The body of `POST /api/v1/skills/:name/export`: the folder to write, with the same fields as an import. */
export type ExportSkillRequest = ImportSkillRequest;

/** The body of a `POST /api/v1/skills/:name/export` response: the folder that holds the copy. */
export type ExportSkillResponse = {
    path: string;
};

/** The body of a `POST /api/v1/skills/import` response. */
export type ImportSkillResponse = SkillView & {
    /** The copy of the folder that a `replace` overwrote. An import of this path with `replace` restores it. */
    previous?: string;
};

/**
 * The body of `GET /api/v1/skills/:name/file?path=<path>`: one text file of a skill. `path` is relative to the skill
 * folder, for example `SKILL.md` or `references/api.md`.
 */
export type SkillFileView = {
    skill: string;
    path: string;
    content: string;
    /** The digest of the bytes of the file. A save of the file names it as its `baseDigest`. */
    digest: string;
};

/**
 * The body of `PUT /api/v1/skills/:name/file`. Only a custom skill takes a write. A `SKILL.md` for a name that no skill
 * has makes a new custom skill. A `SKILL.md` must keep correct frontmatter, with `name` equal to the skill name.
 */
export type PutSkillFileRequest = {
    path: string;
    content: string;
    /** The digest that the change builds on, `null` for a new file. 409 `stale_revision` when it is not the file on the disk. */
    baseDigest: string | null;
};

/** The body of a `DELETE /api/v1/skills/:name/file?path=<path>` response. The `SKILL.md` of a skill cannot be deleted. */
export type DeleteSkillFileResponse = {
    deleted: true;
};

/** The body of a `DELETE /api/v1/skills/:name` response. Only a custom skill can be deleted. */
export type DeleteSkillResponse = {
    deleted: true;
};

/** The body of `POST /api/v1/skills/import`, on the machine of the server. */
export type ImportSkillRequest = {
    /** Absolute, or relative to the workspace of `analysis`. */
    path: string;
    /** The analysis, by id or name, whose workspace holds a relative `path`. */
    analysis?: string;
    /** Overwrite a custom skill of the same name. A built-in skill stays refused. */
    replace?: boolean;
};

/** One credential slot of a connector, and the credential that fills it. */
export type ConnectorSlotView = {
    slot: string;
    required: boolean;
    /** The source inside the tool that the slot opens, when the tool queries more than one source. */
    unlocks?: string;
    /** The credential name that the slot reads. A slot with no setting reads the credential of the same name. */
    credential: string;
    /** True when the credential gives a value now. The value itself never crosses the wire. */
    resolves: boolean;
};

/** One connector of the registry, with the settings of the user. */
export type ConnectorView = {
    id: string;
    /** The group of the connector, for example `literature` or `chemistry-and-drugs`. */
    category: string;
    description: string;
    /** The endpoint override of the user. */
    endpoint?: string;
    defaultEndpoint?: string;
    slots: ConnectorSlotView[];
};

/** The body of `GET /api/v1/connectors`. */
export type ConnectorList = {
    connectors: ConnectorView[];
};

/**
 * The body of `PATCH /api/v1/connectors/:id`. `endpoint: null` restores the default endpoint. A slot set to `null`
 * reads the credential of the same name again.
 */
export type PatchConnectorRequest = {
    endpoint?: string | null;
    credentials?: Record<string, string | null>;
};

/**
 * Where the value of a credential comes from. The config never holds the value. A `stored` value is in the macOS
 * Keychain, or in a `0600` file, and it never crosses the wire after it is set.
 */
export type CredentialSourceView =
    { kind: "env"; var: string } | { kind: "command"; command: string; format?: "raw" | "exec-credential"; ttlMs?: number } | { kind: "stored" };

/** One credential of the config: its source and whether it gives a value now, or the reason that it does not parse. */
export type CredentialView = { name: string; source: CredentialSourceView; resolves: boolean } | { name: string; problem: string };

/** The body of `GET /api/v1/credentials`. */
export type CredentialList = {
    credentials: CredentialView[];
};

/** The body of `PUT /api/v1/credentials/:name`: the source of the credential. */
/**
 * The body of `PUT /api/v1/credentials/:name`. A `stored` credential carries its value one time, here. The server
 * keeps the value out of the config, and no read gives it back.
 */
export type PutCredentialRequest =
    { kind: "env"; var: string } | { kind: "command"; command: string; format?: "raw" | "exec-credential"; ttlMs?: number } | { kind: "stored"; value: string };

/** The body of a `DELETE /api/v1/credentials/:name` response. The stored value goes too. */
export type DeleteCredentialResponse = {
    deleted: true;
};

/** The entry of the MCP Registry that an install used. */
export type McpRegistrySource = { name: string; version: string };

/** An MCP server entry, as the config holds it. A secret in `env` or `headers` is a `${cred:<name>}` reference. */
export type McpEntryView =
    | {
          type: "stdio";
          command: string;
          args: string[];
          env: Record<string, string>;
          approval: "always" | "never";
          scriptable: boolean;
          enabled: boolean;
          /** Absent: the user wrote the entry, or an older install did not store its source. */
          registry?: McpRegistrySource;
      }
    | {
          type: "http";
          url: string;
          headers: Record<string, string>;
          auth?: "oauth";
          approval: "always" | "never";
          scriptable: boolean;
          enabled: boolean;
          /** Absent: the user wrote the entry, or an older install did not store its source. */
          registry?: McpRegistrySource;
      };

/** One MCP server of the config, valid or with the reason that it is not. */
export type McpServerView =
    | {
          name: string;
          entry: McpEntryView;
          /** For an HTTP server with OAuth: true when the token store holds tokens for its URL. */
          signedIn?: boolean;
          /** The last failed start of the server in this server process. A later start clears it. */
          startFailure?: McpStartFailureView;
      }
    | { name: string; problem: string };

/** Why an MCP server did not start, and when. `at` is an ISO 8601 time. */
export type McpStartFailureView = {
    at: string;
    reason: string;
};

/** The body of `GET /api/v1/mcp`. */
export type McpServerList = {
    servers: McpServerView[];
};

/**
 * The body of `POST /api/v1/mcp`. The server validates `entry` against the MCP entry schema of the config and fills
 * its defaults.
 */
export type AddMcpServerRequest = {
    name: string;
    entry: unknown;
};

/** The body of `PATCH /api/v1/mcp/:name`. */
export type PatchMcpServerRequest = {
    enabled: boolean;
};

/** The body of a `DELETE /api/v1/mcp/:name` response. */
export type DeleteMcpServerResponse = {
    deleted: true;
};

/** Where the browser signs in to an MCP server: the authorization page, and the loopback callback that waits for the redirect. */
export type McpAuthorization = {
    url: string;
    /** The callback on a loopback port of the machine of the server. A browser on a different computer cannot reach it. */
    callbackUrl: string;
};

/**
 * One frame of the SSE response of `POST /api/v1/mcp/:name/auth`. The stream gives `authorize` first, and the
 * outcome last. The client opens the page and shows the URL: the desktop of the person belongs to the client.
 * A refusal before the sign-in starts, for example a server with no OAuth, is a JSON error body, not a stream.
 */
export type McpAuthFrame = ({ type: "authorize" } & McpAuthorization) | { type: "signed_in" } | { type: "failed"; error: ApiError };

/** What the authorization server did with the tokens: revoked them, or got no request because it has no revocation endpoint or the server held no tokens. */
export type McpRevocationView = { status: "revoked" | "no_endpoint" | "not_signed_in" } | { status: "failed"; reason: string };

/** The body of a `DELETE /api/v1/mcp/:name/auth` response: no token of the server remains. */
export type McpLogoutResponse = {
    signedIn: false;
    revocation: McpRevocationView;
};

/** An MCP server that the config of a different harness defines, for an import. The values of `env` and `headers` never cross the wire. */
export type McpCandidateView = {
    /** The name of the server in the other config. */
    name: string;
    /** The harness that holds it, for example "Claude Code" or "Cursor". */
    source: string;
    /** The config file that holds it. An import names this path. */
    sourcePath: string;
    type: "stdio" | "http";
    command?: string;
    args?: string[];
    url?: string;
    /** The variables of a local server. An import stores each value as a credential. */
    envKeys: string[];
    /** The headers of an HTTP server. An import stores each value as a credential. */
    headerKeys: string[];
    /** The reason that an import under the same name refuses it, for example a name that the config has already. */
    conflict?: string;
};

/** The body of `GET /api/v1/mcp/found`: the MCP servers in the configs of other harnesses on this machine. */
export type McpCandidateList = {
    candidates: McpCandidateView[];
};

/**
 * The body of `POST /api/v1/mcp/import`. The server copies the entry of the other config, stores each value of `env`
 * and `headers` as a credential, and puts a `${cred:<name>}` reference in its place.
 */
export type ImportMcpServerRequest = {
    sourcePath: string;
    name: string;
    /** The name in this config. Absent: the name of the other config. */
    as?: string;
};

/** One value that a server of the MCP Registry asks for when it is added. */
export type RegistryInputView = {
    /** The name of the variable, or of the header. */
    name: string;
    kind: "env" | "header";
    description?: string;
    required: boolean;
    /** A secret value goes to a stored credential, never into the config. */
    secret: boolean;
    default?: string;
};

/** One way to run a server of the MCP Registry: a package that a local command runs, or a remote URL. */
export type RegistryInstallView = {
    /** The index of the option in the entry of the registry. An install names it. */
    id: number;
    kind: "npm" | "pypi" | "oci" | "remote";
    /** What runs, for a person: for example `npx -y @scope/server@1.2.0` or the URL. */
    label: string;
    inputs: RegistryInputView[];
};

/** One server of the MCP Registry. */
export type RegistryServerView = {
    /** The name in the registry, for example `io.github.owner/server`. */
    name: string;
    title?: string;
    description: string;
    version: string;
    repository?: string;
    installs: RegistryInstallView[];
};

/** The body of `GET /api/v1/mcp/registry?search=<text>`: a page of the official MCP Registry. */
export type RegistryServerList = {
    servers: RegistryServerView[];
    nextCursor?: string;
};

/**
 * The body of `POST /api/v1/mcp/install`. The server reads the entry of the registry again, builds the config entry
 * of the chosen option, stores each secret input as a credential, and puts each other input in the entry.
 */
export type InstallMcpServerRequest = {
    registryName: string;
    version: string;
    install: number;
    /** The `label` of the option that the person accepted. The install is refused when the registry gives a different one. */
    command: string;
    /** The name in this config. */
    name: string;
    inputs: Record<string, string>;
};

export type TemplateGapView = {
    reason: string;
    reference?: string;
    message: string;
};

export type TemplateVersionSummaryView = {
    version: number;
    ref: string;
    invalid: boolean;
    pinned: boolean;
    directory: string;
    modifiedAt?: string;
    gaps: TemplateGapView[];
};

export type TemplateView = {
    id: string;
    version: number;
    ref: string;
    label: string;
    description: string;
    language?: "R" | "python";
    realizes: string[];
    packages: string[];
    entrypoint?: string;
    invalid: boolean;
    pinned: boolean;
    versions: TemplateVersionSummaryView[];
    directory: string;
    modifiedAt?: string;
    gaps: TemplateGapView[];
};

export type TemplateDetail = TemplateView & {
    body: string;
    files: string[];
    notes?: string;
};

export type TemplateList = {
    templates: TemplateView[];
};

export type ImportTemplateRequest = {
    path: string;
    analysis?: string;
    replace?: boolean;
};

export type ImportTemplateResponse = TemplateDetail & {
    previous?: string;
};

export type ExportTemplateRequest = {
    path: string;
    analysis?: string;
    version?: number;
    replace?: boolean;
};

export type ExportTemplateResponse = {
    path: string;
    version: number;
};

export type TemplateFileView = {
    id: string;
    version: number;
    path: string;
    content: string;
    /** The digest of the bytes of the file. A save of the file names it as its `baseDigest`. */
    digest: string;
};

export type PutTemplateFileRequest = {
    path: string;
    content: string;
    /** The digest that the change builds on, `null` for a new file. 409 `stale_revision` when it is not the file on the disk. */
    baseDigest: string | null;
};

export type DeleteTemplateResponse = {
    deleted: true;
    version?: number;
};

export type DeleteTemplateFileResponse = {
    deleted: true;
    version: number;
};

export type RenderTemplateRequest = {
    /** Installed template id (`my-de`), custom ref (`custom/my-de@1`), or local directory path. */
    target: string;
    version?: number;
    analysis?: string;
    /** When true, restrict rendering strictly to stored pinned custom template versions and never read workspace directories. */
    storedOnly?: boolean;
    slots: Record<string, unknown>;
};

export type RenderTemplateResponse =
    | {
          ok: true;
          ref: string;
          language: "R" | "python";
          entrypoint: string;
          script: string;
          files: { path: string; content: string }[];
          slots: { name: string; value?: unknown; source: string; adaptable: boolean; lines: number[] }[];
      }
    | {
          ok: false;
          message: string;
          issues: { slot?: string; field?: string; reason?: string; message?: string; permitted?: string[] }[];
      };
