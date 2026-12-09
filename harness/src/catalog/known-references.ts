import { CONNECTOR_IDS } from "../connectors/registry.js";
import type { KnownReferences } from "./agent-files.js";
import { BUILTIN_AGENT_IDS } from "./builtins.js";
import type { AgentCatalog } from "./types.js";

/** The built-in agents, the connectors, the MCP servers, and the skills that a catalog knows, for the gaps of an agent draft. */
export async function knownReferencesOf(catalog: AgentCatalog): Promise<KnownReferences> {
    const [servers, skills] = await Promise.all([catalog.mcpServers(), catalog.skills.list()]);
    return {
        builtinIds: BUILTIN_AGENT_IDS,
        connectors: new Set(CONNECTOR_IDS),
        mcpServers: new Set(servers.map((server) => server.name)),
        skills: new Set(skills.map((skill) => skill.name)),
    };
}
