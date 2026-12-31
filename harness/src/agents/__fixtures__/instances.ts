import type { AgentInstances } from "../instances.js";

const unused = (name: string) => (): never => {
    throw new Error(`the test reached AgentInstances.${name}`);
};

/** The instances of a test that builds a tool and never starts an agent. */
export const UNUSED_INSTANCES: AgentInstances = {
    start: unused("start"),
    resolve: unused("resolve"),
    send: unused("send"),
    instancesOf: unused("instancesOf"),
    beginTurn: unused("beginTurn"),
    historyOf: unused("historyOf"),
    endTurn: unused("endTurn"),
    releaseTurn: unused("releaseTurn"),
    toolsFor: unused("toolsFor"),
    refuseUnknown: unused("refuseUnknown"),
    inboxOf: unused("inboxOf"),
};
