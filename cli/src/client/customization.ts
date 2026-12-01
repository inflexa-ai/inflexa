import type { Result, ResultAsync } from "neverthrow";

import type {
    AddMcpServerRequest,
    AgentDetail,
    CloneAgentRequest,
    FoundAgentList,
    ImportAgentRequest,
    ImportSkillRequest,
    ExportSkillRequest,
    ExportSkillResponse,
    ExportAgentRequest,
    ExportAgentResponse,
    ImportAgentResponse,
    ImportSkillResponse,
    DeleteSkillResponse,
    SkillFileView,
    AgentList,
    ConnectorList,
    ConnectorView,
    CredentialList,
    CredentialView,
    DeleteAgentResponse,
    DeleteCredentialResponse,
    ImportMcpServerRequest,
    InstallMcpServerRequest,
    McpCandidateList,
    RegistryServerList,
    RoleView,
    SkillDetail,
    DeleteMcpServerResponse,
    McpAuthFrame,
    McpLogoutResponse,
    McpServerList,
    McpServerView,
    PatchAgentRequest,
    PatchConnectorRequest,
    PutCredentialRequest,
    RenderTemplateRequest,
    RenderTemplateResponse,
    SkillList,
    TemplateDetail,
    TemplateFileView,
    TemplateList,
    ImportTemplateRequest,
    ImportTemplateResponse,
    ExportTemplateRequest,
    ExportTemplateResponse,
    DeleteTemplateResponse,
} from "../api/customization.ts";
import { DEFAULT_CLIENT_OPTS, request, streamRequest, type ClientError, type ClientOpts } from "./api.ts";

/** `GET /api/v1/catalog/agents`: each built-in agent, each custom agent, and each draft, with the gaps. */
export function fetchAgents(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<AgentList, ClientError> {
    return request<AgentList>("GET", "/api/v1/catalog/agents", {}, opts);
}

/** `GET /api/v1/catalog/agents/:id`: one agent with its prompt. 404 `not_found` for an unknown id. */
export function fetchAgent(id: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<AgentDetail, ClientError> {
    return request<AgentDetail>("GET", `/api/v1/catalog/agents/${encodeURIComponent(id)}`, {}, opts);
}

/** `POST /api/v1/catalog/agents/:id/clone`: copy a built-in executor into a new agent file. 409 `conflict` for a taken id. */
export function cloneAgent(
    id: string,
    newId: string,
    description: string | undefined,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AgentDetail, ClientError> {
    const body: CloneAgentRequest = description === undefined ? { newId } : { newId, description };
    return request<AgentDetail>("POST", `/api/v1/catalog/agents/${encodeURIComponent(id)}/clone`, { body }, opts);
}

/** `GET /api/v1/catalog/agents/found`: the agent files in the agent directories of other harnesses. */
export function fetchFoundAgents(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<FoundAgentList, ClientError> {
    return request<FoundAgentList>("GET", "/api/v1/catalog/agents/found", {}, opts);
}

/** `POST /api/v1/catalog/agents/import`: convert the agent file of another harness. Absent `role`: `executor`. */
export function importAgent(body: ImportAgentRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ImportAgentResponse, ClientError> {
    return request<ImportAgentResponse>("POST", "/api/v1/catalog/agents/import", { body }, opts);
}

/** `POST /api/v1/catalog/agents/:id/export`: copy the file of a custom agent. 403 `forbidden` for a built-in agent. */
export function exportAgent(id: string, body: ExportAgentRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ExportAgentResponse, ClientError> {
    return request<ExportAgentResponse>("POST", `/api/v1/catalog/agents/${encodeURIComponent(id)}/export`, { body }, opts);
}

/** `PATCH /api/v1/catalog/agents/:id`: turn an agent on or off, or attach or detach a connector, an MCP server, or a skill. */
export function patchAgent(id: string, body: PatchAgentRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<AgentDetail, ClientError> {
    return request<AgentDetail>("PATCH", `/api/v1/catalog/agents/${encodeURIComponent(id)}`, { body }, opts);
}

/** `DELETE /api/v1/catalog/agents/:id`: delete a custom agent file. 403 `forbidden` for a built-in agent. */
export function deleteAgent(id: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DeleteAgentResponse, ClientError> {
    return request<DeleteAgentResponse>("DELETE", `/api/v1/catalog/agents/${encodeURIComponent(id)}`, {}, opts);
}

/** `GET /api/v1/skills`: the built-in and the custom skills, and each skill directory that the store leaves out. */
export function fetchSkills(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SkillList, ClientError> {
    return request<SkillList>("GET", "/api/v1/skills", {}, opts);
}

/** `GET /api/v1/skills/:name`: one skill with its text and the paths of its other files. */
export function fetchSkill(name: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SkillDetail, ClientError> {
    return request<SkillDetail>("GET", `/api/v1/skills/${encodeURIComponent(name)}`, {}, opts);
}

/** `GET /api/v1/skills/found`: the skills in the usual skill directories of other harnesses. */
export function fetchFoundSkills(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SkillList, ClientError> {
    return request<SkillList>("GET", "/api/v1/skills/found", {}, opts);
}

/** `GET /api/v1/skills?dir=<dir>`: the skills in a directory that the user names. `dir` is absolute. */
export function findSkills(dir: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SkillList, ClientError> {
    return request<SkillList>("GET", `/api/v1/skills?dir=${encodeURIComponent(dir)}`, {}, opts);
}

/** `POST /api/v1/skills/:name/export`: copy one skill to a folder. */
export function exportSkill(name: string, body: ExportSkillRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ExportSkillResponse, ClientError> {
    return request<ExportSkillResponse>("POST", `/api/v1/skills/${encodeURIComponent(name)}/export`, { body }, opts);
}

/** `POST /api/v1/skills/import`: copy one skill directory into the custom skills. */
export function importSkill(body: ImportSkillRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ImportSkillResponse, ClientError> {
    return request<ImportSkillResponse>("POST", "/api/v1/skills/import", { body }, opts);
}

/** `GET /api/v1/skills/:name/file?path=<path>`: one text file of a skill, by its path inside the skill folder. */
export function fetchSkillFile(name: string, path: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SkillFileView, ClientError> {
    return request<SkillFileView>("GET", `/api/v1/skills/${encodeURIComponent(name)}/file?path=${encodeURIComponent(path)}`, {}, opts);
}

/** `DELETE /api/v1/skills/:name`: delete a custom skill. 403 `forbidden` for a built-in skill. */
export function deleteSkill(name: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DeleteSkillResponse, ClientError> {
    return request<DeleteSkillResponse>("DELETE", `/api/v1/skills/${encodeURIComponent(name)}`, {}, opts);
}

export function fetchTemplates(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<TemplateList, ClientError> {
    return request<TemplateList>("GET", "/api/v1/templates", {}, opts);
}

export function fetchTemplate(id: string, version?: number, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<TemplateDetail, ClientError> {
    const query = version === undefined ? "" : `?version=${encodeURIComponent(String(version))}`;
    return request<TemplateDetail>("GET", `/api/v1/templates/${encodeURIComponent(id)}${query}`, {}, opts);
}

export function importTemplate(body: ImportTemplateRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ImportTemplateResponse, ClientError> {
    return request<ImportTemplateResponse>("POST", "/api/v1/templates/import", { body }, opts);
}

export function exportTemplate(
    id: string,
    body: ExportTemplateRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<ExportTemplateResponse, ClientError> {
    return request<ExportTemplateResponse>("POST", `/api/v1/templates/${encodeURIComponent(id)}/export`, { body }, opts);
}

export function deleteTemplate(
    id: string,
    options: { readonly version?: number; readonly force?: boolean } = {},
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<DeleteTemplateResponse, ClientError> {
    const params = new URLSearchParams();
    if (options.version !== undefined) params.set("version", String(options.version));
    if (options.force === true) params.set("force", "true");
    const qs = params.toString();
    return request<DeleteTemplateResponse>("DELETE", `/api/v1/templates/${encodeURIComponent(id)}${qs.length > 0 ? `?${qs}` : ""}`, {}, opts);
}

export function fetchTemplateFile(
    id: string,
    path: string,
    version?: number,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<TemplateFileView, ClientError> {
    const params = new URLSearchParams({ path });
    if (version !== undefined) params.set("version", String(version));
    return request<TemplateFileView>("GET", `/api/v1/templates/${encodeURIComponent(id)}/file?${params.toString()}`, {}, opts);
}

export function renderTemplate(body: RenderTemplateRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<RenderTemplateResponse, ClientError> {
    return request<RenderTemplateResponse>("POST", "/api/v1/templates/render", { body }, opts);
}

/** `GET /api/v1/connectors`: each connector with its settings and the state of each credential slot. */
export function fetchConnectors(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ConnectorList, ClientError> {
    return request<ConnectorList>("GET", "/api/v1/connectors", {}, opts);
}

/** `PATCH /api/v1/connectors/:id`: change the settings of one connector. */
export function patchConnector(id: string, body: PatchConnectorRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ConnectorView, ClientError> {
    return request<ConnectorView>("PATCH", `/api/v1/connectors/${encodeURIComponent(id)}`, { body }, opts);
}

/** `GET /api/v1/credentials`: each credential of the config and whether it gives a value. Never a value. */
export function fetchCredentials(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CredentialList, ClientError> {
    return request<CredentialList>("GET", "/api/v1/credentials", {}, opts);
}

/** `PUT /api/v1/credentials/:name`: declare where the value of a credential comes from. */
export function putCredential(name: string, body: PutCredentialRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CredentialView, ClientError> {
    return request<CredentialView>("PUT", `/api/v1/credentials/${encodeURIComponent(name)}`, { body }, opts);
}

/** `GET /api/v1/mcp`: each MCP server of the config, valid or with its problem. */
export function fetchMcpServers(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<McpServerList, ClientError> {
    return request<McpServerList>("GET", "/api/v1/mcp", {}, opts);
}

/** `POST /api/v1/mcp`: add an MCP server. 409 `conflict` for a taken name. */
export function addMcpServer(body: AddMcpServerRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<McpServerView, ClientError> {
    return request<McpServerView>("POST", "/api/v1/mcp", { body }, opts);
}

/** `PATCH /api/v1/mcp/:name`: turn an MCP server on or off. */
export function patchMcpServer(name: string, enabled: boolean, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<McpServerView, ClientError> {
    return request<McpServerView>("PATCH", `/api/v1/mcp/${encodeURIComponent(name)}`, { body: { enabled } }, opts);
}

/** `DELETE /api/v1/mcp/:name`: remove an MCP server, with its tokens. */
export function deleteMcpServer(name: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DeleteMcpServerResponse, ClientError> {
    return request<DeleteMcpServerResponse>("DELETE", `/api/v1/mcp/${encodeURIComponent(name)}`, {}, opts);
}

/**
 * `POST /api/v1/mcp/:name/auth`: sign in to an MCP server in the browser. The stream gives the authorization page
 * first, and the outcome when the person finishes.
 */
export function signInMcpServer(
    name: string,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AsyncGenerator<Result<McpAuthFrame, ClientError>>, ClientError> {
    return streamRequest<McpAuthFrame>("POST", `/api/v1/mcp/${encodeURIComponent(name)}/auth`, {}, opts);
}

/** `DELETE /api/v1/mcp/:name/auth`: delete the stored tokens of an MCP server. */
export function signOutMcpServer(name: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<McpLogoutResponse, ClientError> {
    return request<McpLogoutResponse>("DELETE", `/api/v1/mcp/${encodeURIComponent(name)}/auth`, {}, opts);
}

/** `PUT /api/v1/catalog/roles/:role`: make an agent the active agent of its role. */
export function chooseRoleAgent(role: string, agentId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<RoleView, ClientError> {
    return request<RoleView>("PUT", `/api/v1/catalog/roles/${encodeURIComponent(role)}`, { body: { agentId } }, opts);
}

/** `DELETE /api/v1/credentials/:name`: remove a credential and its stored value. */
export function deleteCredential(name: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DeleteCredentialResponse, ClientError> {
    return request<DeleteCredentialResponse>("DELETE", `/api/v1/credentials/${encodeURIComponent(name)}`, {}, opts);
}

/** `GET /api/v1/mcp/found`: the MCP servers in the configs of other harnesses, with no value. */
export function fetchMcpCandidates(opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<McpCandidateList, ClientError> {
    return request<McpCandidateList>("GET", "/api/v1/mcp/found", {}, opts);
}

/** `POST /api/v1/mcp/import`: copy a server of a different harness, with each value as a stored credential. */
export function importMcpServer(body: ImportMcpServerRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<McpServerView, ClientError> {
    return request<McpServerView>("POST", "/api/v1/mcp/import", { body }, opts);
}

/** `GET /api/v1/mcp/registry`: a page of the official MCP Registry. */
export function searchMcpRegistry(
    search: string,
    cursor: string | undefined,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<RegistryServerList, ClientError> {
    const query = new URLSearchParams({ search });
    if (cursor !== undefined) query.set("cursor", cursor);
    return request<RegistryServerList>("GET", `/api/v1/mcp/registry?${query.toString()}`, {}, opts);
}

/** `POST /api/v1/mcp/install`: add a server of the MCP Registry, with each secret input as a stored credential. */
export function installMcpServer(body: InstallMcpServerRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<McpServerView, ClientError> {
    return request<McpServerView>("POST", "/api/v1/mcp/install", { body }, opts);
}
