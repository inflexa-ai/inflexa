import { createSignal } from "solid-js";
import type { ResultAsync } from "neverthrow";

import type { AgentInstance, AgentList } from "../../api/conversation.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { fetchAgents } from "../../client/conversation.ts";
import { getLogger } from "../../lib/log.ts";

// The agent instances of the open thread: the planner and the analogy agent, each a child thread with its own state,
// and the run agents of the runs that the thread follows. One chat screen is mounted at a time, thus a module
// singleton is correct.

/** The kind of an agent instance. */
export type AgentKind = AgentInstance["kind"];

/** The tool of the chat agent that starts an agent instance, and the tool that sends a message to one by its handle. */
const START_AGENT_TOOL = "start_agent";
const SEND_TO_AGENT_TOOL = "send_to_agent";

/** True for a call of the chat agent that reaches an agent instance. */
export function isAgentTool(toolName: string): boolean {
    return toolName === START_AGENT_TOOL || toolName === SEND_TO_AGENT_TOOL;
}

/**
 * The agent that a call of the chat agent names, from the detail of the call: `<role>: <brief>` for a start, and
 * `<handle>: <message>` for a send. A start names the role, because the handle of a new agent comes with its report.
 */
export function agentTargetOf(part: { readonly toolName: string; readonly detail?: string }): { readonly start: boolean; readonly name: string } | undefined {
    if (!isAgentTool(part.toolName)) return undefined;
    const name = (part.detail ?? "").split(":", 1)[0]?.trim() ?? "";
    return { start: part.toolName === START_AGENT_TOOL, name: name === "" ? "agent" : name };
}

const RUN_AGENT_HANDLE_PREFIX = "run-";

/** True for the handle of a run agent, for example `run-3f9a1c2e`. The handle of a planner or an analogy agent names its role. */
export function isRunAgentHandle(handle: string): boolean {
    return handle.startsWith(RUN_AGENT_HANDLE_PREFIX);
}

/** The opening of the tag of a report, and of the header of a report that a transcript stored before the tag. */
const REPORT_HEADS = [
    { start: '<from agent="', end: '" kind="report"' },
    { start: "[from ", end: ", report" },
] as const;

/**
 * The handle of the agent whose report a text carries, from the tag of the report, for example
 * `<from agent="planner-2" kind="report" generation="1">`, or from the header `[from planner-2, report, generation 1]` of a stored report.
 */
export function reporterOf(text: string): string | undefined {
    for (const head of REPORT_HEADS) {
        const start = text.indexOf(head.start);
        if (start === -1) continue;
        const end = text.indexOf(head.end, start);
        if (end !== -1) return text.slice(start + head.start.length, end);
    }
    return undefined;
}

/** How long an idle agent stays in the rail after the newest activity of the agents of the thread. */
const RECENT_AGENT_MS = 24 * 3600 * 1000;

/**
 * The agents that the rail shows, and the count of the agents that it folds: an idle agent whose last activity is
 * more than a day older than the newest activity of the agents of the thread. The picker lists each agent.
 */
export function railAgents(list: readonly AgentInstance[]): {
    readonly shown: readonly AgentInstance[];
    readonly earlier: number;
} {
    const newest = Math.max(...list.map((agent) => Date.parse(agent.lastActiveAt)));
    const shown = list.filter((agent) => agent.state !== "idle" || newest - Date.parse(agent.lastActiveAt) <= RECENT_AGENT_MS);
    return { shown, earlier: list.length - shown.length };
}

/** The word of each state of an instance. An instance that asks waits for the answer of the chat agent. */
export const AGENT_STATE_WORD: Readonly<Record<AgentInstance["state"], string>> = {
    working: "works",
    asking: "waits for answer",
    idle: "idle",
};

const [instances, setInstances] = createSignal<readonly AgentInstance[]>([]);

/** The agent instances of the open thread, in the order of the kind. Read in a tracking scope. */
export const agentInstances = instances;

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

export const DEFAULT_AGENTS_OPTS: AgentsOpts = {
    fetchAgents: (analysisId, threadId) => fetchAgents(analysisId, threadId),
};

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
