import { createSignal } from "solid-js";

import type { AgentInstance } from "../../api/conversation.ts";

// The agent instances of the open thread: the planner and the analogy agent, each a child thread with its own state.
// One chat screen is mounted at a time, thus a module singleton is correct.

/** The kind of an agent instance. */
export type AgentKind = AgentInstance["kind"];

/**
 * The tool of the chat agent that sends a message to each kind of instance. A call of the tool is the message: it
 * starts a turn of the instance, or it answers the question of the instance.
 */
const TOOL_OF_KIND: Readonly<Record<AgentKind, string>> = { planner: "generate_plan", analogy: "generate_analogy_report" };

/** The kind of the instance that a tool of the chat agent sends to, or `undefined` for each other tool. */
export function agentKindOfTool(toolName: string): AgentKind | undefined {
    if (toolName === TOOL_OF_KIND.planner) return "planner";
    if (toolName === TOOL_OF_KIND.analogy) return "analogy";
    return undefined;
}

/** The tool of the chat agent that sends to an instance of the kind. */
export function toolOfAgentKind(kind: AgentKind): string {
    return TOOL_OF_KIND[kind];
}

const [instances, setInstances] = createSignal<readonly AgentInstance[]>([]);

/** The agent instances of the open thread, in the order of the kind. Read in a tracking scope. */
export const agentInstances = instances;

/** Replace the agent instances with the list of the open thread. */
export function setAgentInstances(list: readonly AgentInstance[]): void {
    setInstances([...list]);
}

/** Forget the agent instances, for a swap of the open thread. */
export function clearAgentInstances(): void {
    setInstances([]);
}
