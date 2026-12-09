import type { AgentCatalog } from "../catalog/types.js";
import type { ResolvedCatalog } from "../catalog/resolve.js";
import type { Tool } from "../tools/define-tool.js";
import { CONNECTORS, type ConnectorContext } from "./registry.js";

/** What each connector of one agent shares: the services of the composition, not the settings of a connector. */
export type ConnectorBase = Omit<ConnectorContext, "credential" | "endpoint" | "personAnswers">;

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
    personAnswers = false,
): Tool[] {
    const tools: Tool[] = [];
    const seen = new Set<string>();
    for (const id of connectorIds) {
        const definition = CONNECTORS.get(id);
        const settings = resolved.connectors.get(id);
        if (definition === undefined || settings === undefined) continue;
        const context: ConnectorContext = {
            ...base,
            credential: (slot) => catalog.credential(settings.credentials?.[slot] ?? slot),
            endpoint: settings.endpoint ?? definition.defaultEndpoint,
            personAnswers,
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
