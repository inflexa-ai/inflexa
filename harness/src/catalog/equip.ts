/**
 * What one agent gets from the catalog when it is built for a turn or a step: the tools of its connectors, the index
 * of its skills, and the tools of its MCP servers.
 */

import { buildConnectorTools, connectorCredential, type ConnectorBase } from "../connectors/build.js";
import type { SignInNeed } from "./sign-in.js";
import { KNOWLEDGE_CONNECTOR_ID } from "../connectors/registry.js";
import type { Tool } from "../tools/define-tool.js";
import type { CredentialRead } from "../tools/lib/credential.js";
import { skillIndex } from "../tools/sandbox/skills.js";
import { agentOfRole, builtinOfRole, resolveCatalog, type ResolveOptions, type ResolvedAgent, type ResolvedCatalog } from "./resolve.js";
import type { AgentAttachments, AgentCatalog, AgentCatalogs, CatalogOwner, CatalogSession, SingleAgentRole, SkillStore } from "./types.js";

/** The MCP tools of an agent: each is a direct tool, and the tools of a scriptable server are also script tools. */
export type McpAgentTools = {
    readonly direct: readonly Tool[];
    readonly script: readonly Tool[];
    /** The attached servers that did not start, with the reason. Their tools are absent. */
    readonly unavailable: readonly McpServerFailure[];
};

/** An MCP server that did not start or did not list its tools. */
export type McpServerFailure = {
    readonly server: string;
    /** The URL of the server, or the command of a local server. */
    readonly target?: string;
    readonly at: Date;
    /** Why the server is absent. It holds no error output of the server, thus a system prompt can show it. */
    readonly reason: string;
    /** The sign-in that repairs the failure, when a new sign-in repairs it. */
    readonly signIn?: SignInNeed;
    /** The last error output of a local server, for the host and the log. It never reaches a prompt. */
    readonly stderr?: string;
};

/**
 * The part of a system prompt that names each attached MCP server that did not start, or `undefined` when each one
 * started. Without it, an agent that misses the tools of a server guesses a reason.
 */
export function mcpFailureNotice(unavailable: readonly McpServerFailure[]): string | undefined {
    if (unavailable.length === 0) return undefined;
    return [
        "## MCP Servers That Did Not Start",
        "",
        "These attached MCP servers did not start for this turn, thus their tools are absent:",
        "",
        ...unavailable.map((failure) => `- \`${failure.server}\`: ${failure.reason}`),
    ].join("\n");
}

/** The MCP side of the catalog services. The harness connects to each server at its first use. */
export type McpToolSource = {
    readonly toolsFor: (servers: readonly string[], resolved: ResolvedCatalog, owner: CatalogOwner) => Promise<McpAgentTools>;
};

/** What the harness needs to build an agent from the catalog. The assembly makes it one time. */
export type CatalogServices = {
    readonly catalogs: AgentCatalogs;
    readonly connectorBase: ConnectorBase;
    readonly mcp: McpToolSource;
    /** What the host permits in each catalog, for example no local MCP server. */
    readonly resolve?: ResolveOptions;
};

/** The catalog of one owner, as the work of one session reads it. */
export type OwnedCatalog = {
    readonly owner: CatalogOwner;
    readonly catalog: AgentCatalog;
    readonly resolve?: ResolveOptions;
};

export function catalogOf(services: Pick<CatalogServices, "catalogs" | "resolve">, owner: CatalogOwner, session: CatalogSession): OwnedCatalog {
    return { owner, catalog: services.catalogs.for(owner, session), resolve: services.resolve };
}

/** The resolution of the catalog of an owner, with what the host permits. */
export function resolveOwned(owned: OwnedCatalog): Promise<ResolvedCatalog> {
    return resolveCatalog(owned.catalog, owned.resolve);
}

export type AgentEquipment = {
    readonly connectorIds: readonly string[];
    readonly connectorTools: readonly Tool[];
    /** The `github` credential of the owner at the call. The `download` tool copies a repository with it. */
    readonly githubToken: CredentialRead;
    readonly skills: readonly string[];
    readonly skillIndex: string | undefined;
    readonly skillStore: SkillStore;
    readonly mcp: McpAgentTools;
    /** Each attached MCP server that needs a sign-in. */
    readonly signInNeeded: readonly SignInNeed[];
};

const NO_MCP_TOOLS: McpAgentTools = { direct: [], script: [], unavailable: [] };

/** The equipment of the attachments of one agent. */
export async function equipAttachments(
    services: CatalogServices,
    owned: OwnedCatalog,
    resolved: ResolvedCatalog,
    attachments: AgentAttachments,
): Promise<AgentEquipment> {
    const connectorTools = buildConnectorTools(owned.catalog, resolved, attachments.connectors, services.connectorBase);
    const [listed, mcp] = await Promise.all([
        owned.catalog.skills.list(),
        attachments.mcp.length === 0 ? Promise.resolve(NO_MCP_TOOLS) : services.mcp.toolsFor(attachments.mcp, resolved, owned.owner),
    ]);
    return {
        connectorIds: attachments.connectors,
        connectorTools,
        githubToken: () => connectorCredential(owned.catalog, resolved, "github", "github"),
        skills: attachments.skills,
        skillIndex: skillIndex(listed, attachments.skills),
        skillStore: owned.catalog.skills,
        mcp,
        signInNeeded: mcp.unavailable.flatMap((failure): SignInNeed[] => (failure.signIn === undefined ? [] : [failure.signIn])),
    };
}

export function equipAgent(services: CatalogServices, owned: OwnedCatalog, resolved: ResolvedCatalog, agent: ResolvedAgent): Promise<AgentEquipment> {
    return equipAttachments(services, owned, resolved, agent.attachments);
}

/** The active agent of a role, with its prompt body and its equipment. */
export type RoleSetup = {
    readonly agent: ResolvedAgent;
    readonly equipment: AgentEquipment;
};

/** The setup of the active agent of `role` in a resolved catalog, or `undefined` when the role is off. */
export async function roleSetupIn(
    services: CatalogServices,
    owned: OwnedCatalog,
    resolved: ResolvedCatalog,
    role: SingleAgentRole,
): Promise<RoleSetup | undefined> {
    const agent = agentOfRole(resolved, role);
    return agent === undefined ? undefined : { agent, equipment: await equipAgent(services, owned, resolved, agent) };
}

/**
 * The setup of the active agent of a role that cannot be off. The built-in agent of the role is the fallback of a
 * catalog that holds no agent of the role, for example an empty catalog of a test.
 */
export async function requiredRoleSetup(services: CatalogServices, owned: OwnedCatalog, resolved: ResolvedCatalog, role: SingleAgentRole): Promise<RoleSetup> {
    const agent = agentOfRole(resolved, role) ?? builtinOfRole(role);
    return { agent, equipment: await equipAgent(services, owned, resolved, agent) };
}

/** The setup of the active agent of `role` from the catalog of an owner now, or `undefined` when the role is off. */
export async function roleSetupOf(services: CatalogServices, owned: OwnedCatalog, role: SingleAgentRole): Promise<RoleSetup | undefined> {
    return roleSetupIn(services, owned, await resolveOwned(owned), role);
}

/** The knowledge connector is a gate: each agent builds the tools of the knowledge plane itself. */
export function attachesKnowledge(equipment: Pick<AgentEquipment, "connectorIds">): boolean {
    return equipment.connectorIds.includes(KNOWLEDGE_CONNECTOR_ID);
}
