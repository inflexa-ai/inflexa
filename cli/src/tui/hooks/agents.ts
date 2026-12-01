import { createSignal } from "solid-js";
import type { ResultAsync } from "neverthrow";

import type { AgentInstance, AgentList } from "../../api/conversation.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { fetchAgents } from "../../client/conversation.ts";
import { getLogger } from "../../lib/log.ts";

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

/** The word of each state of an instance. An instance that asks waits for the answer of the chat agent. */
export const AGENT_STATE_WORD: Readonly<Record<AgentInstance["state"], string>> = { working: "works", asking: "waits for answer", idle: "idle" };

const [instances, setInstances] = createSignal<readonly AgentInstance[]>([]);

/** The agent instances of the open thread, in the order of the kind. Read in a tracking scope. */
export const agentInstances = instances;

/**
 * The handle of the instance of a kind in the open thread. Before the agent list holds the instance, the handle of the
 * one instance of the kind, which is the kind.
 */
export function handleOfKind(kind: AgentKind): string {
    return instances().find((instance) => instance.kind === kind)?.handle ?? kind;
}

/** Replace the agent instances with the list of the open thread. */
export function setAgentInstances(list: readonly AgentInstance[]): void {
    setInstances([...list]);
}

// The token of the newest read or swap. Only the newest read writes: an older read, and a read that a swap outlived,
// must not write over a newer list or over the list of a different thread.
let latestRead = 0;

/** Forget the agent instances, for a swap of the open thread. */
export function clearAgentInstances(): void {
    latestRead += 1;
    setInstances([]);
}

/** The read of the agent list. Tests replace it. */
export type AgentsOpts = {
    /** `GET {T}/agents`. Real: {@link fetchAgents}. */
    readonly fetchAgents: (analysisId: string, threadId: string) => ResultAsync<AgentList, ClientError>;
};

export const DEFAULT_AGENTS_OPTS: AgentsOpts = { fetchAgents: (analysisId, threadId) => fetchAgents(analysisId, threadId) };

/**
 * Read the agent instances of the open thread again. A failed read keeps the list that the rail shows. A read that a
 * newer read or a swap outlived writes nothing.
 */
export async function refreshAgentInstances(analysisId: string, threadId: string, opts: AgentsOpts = DEFAULT_AGENTS_OPTS): Promise<void> {
    const mine = ++latestRead;
    (await opts.fetchAgents(analysisId, threadId)).match(
        (list) => {
            if (mine === latestRead) setInstances(list.agents);
        },
        (e) => getLogger("chat").debug({ threadId, err: describeClientError(e) }, "the agent instances of the thread could not be read"),
    );
}
