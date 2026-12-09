import type { CatalogSession } from "../catalog/types.js";
import type { AgentDefinition } from "../loop/types.js";

/**
 * An agent of a chat thread. Its fixed parts are made one time, with the assembly. Each turn builds the
 * `AgentDefinition` of the turn from the agent catalog of the moment, thus a change of the catalog reaches the next
 * turn, and the tools stay the same for the whole turn.
 */
export type TurnAgent = {
    readonly id: string;
    readonly forTurn: (turn: TurnScope) => Promise<AgentDefinition>;
};

/** The turn that builds an agent: its analysis, the owner of its thread, and its session. */
export type TurnScope = {
    readonly analysisId: string;
    /** The session of the turn. Its person owns the thread, and a chat turn reads the catalog of this person. */
    readonly session: CatalogSession;
};

/** A turn agent whose definition does not change: a test, or a thread type with no catalog attachments. */
export function fixedTurnAgent(agent: AgentDefinition): TurnAgent {
    return { id: agent.id, forTurn: () => Promise.resolve(agent) };
}
