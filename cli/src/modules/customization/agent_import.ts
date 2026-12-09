import type { CustomAgent, ResolvedAgent } from "@inflexa-ai/harness";
import { err, ok, type Result } from "neverthrow";

/** Why a clone cannot run. */
export type CloneError = { readonly type: "unknown_agent"; readonly id: string };

/**
 * The definition of a clone of an agent: its role, its prompt body, its description, and its attachments as the user
 * has them now. The clone has no link to its source, thus a release that changes a built-in agent leaves the clone as
 * it is.
 */
export function cloneDefinition(source: ResolvedAgent | undefined, sourceId: string, newId: string): Result<CustomAgent, CloneError> {
    if (source === undefined) return err({ type: "unknown_agent", id: sourceId });
    return ok({
        id: newId,
        name: newId,
        role: source.role,
        description: source.description,
        prompt: source.prompt,
        connectors: source.attachments.connectors,
        mcp: source.attachments.mcp,
        skills: source.attachments.skills,
    });
}
