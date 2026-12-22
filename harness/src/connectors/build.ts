import type { AgentCatalog } from "../catalog/types.js";
import type { ResolvedCatalog } from "../catalog/resolve.js";
import type { Tool } from "../tools/define-tool.js";
import { CONNECTORS, type ConnectorContext } from "./registry.js";

/** What each connector of one agent shares: the services of the composition, not the settings of a connector. */
export type ConnectorBase = Omit<ConnectorContext, "credential" | "endpoint">;

/** The value of a credential slot of a connector now, under the name that the settings of the owner give it. */
export function connectorCredential(
    catalog: Pick<AgentCatalog, "credential">,
    resolved: Pick<ResolvedCatalog, "connectors">,
    connectorId: string,
    slot: string,
): Promise<string | undefined> {
    return catalog.credential(resolved.connectors.get(connectorId)?.credentials?.[slot] ?? slot);
}

/**
 * The tools of the attached connectors of one agent. Each tool reads its credentials from the catalog at each call,
 * thus a key is never written into a workflow input, a step output, or the definition of an agent.
 * A tool that the host turns off is absent.
 */
export function buildConnectorTools(
    catalog: Pick<AgentCatalog, "credential">,
    resolved: Pick<ResolvedCatalog, "connectors">,
    connectorIds: readonly string[],
    base: ConnectorBase,
): Tool[] {
    const tools: Tool[] = [];
    const seen = new Set<string>();
    for (const id of connectorIds) {
        const definition = CONNECTORS.get(id);
        const settings = resolved.connectors.get(id);
        if (definition === undefined || settings === undefined) continue;
        const context: ConnectorContext = {
            ...base,
            credential: (slot) => connectorCredential(catalog, resolved, id, slot),
            endpoint: settings.endpoint ?? definition.defaultEndpoint,
        };
        const disabled = new Set(settings.disabledTools ?? []);
        for (const tool of definition.tools(context)) {
            if (seen.has(tool.id) || disabled.has(tool.id)) continue;
            seen.add(tool.id);
            tools.push(tool);
        }
    }
    return tools;
}

/** The live lookups of an agent: the outside service of each attached connector that holds data. */
export function liveSourcesOf(connectorIds: readonly string[]): readonly string[] {
    return connectorIds.flatMap((id) => {
        const source = CONNECTORS.get(id)?.liveSource;
        return source === undefined || source === null ? [] : [source];
    });
}
