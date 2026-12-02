/**
 * The kinds of the items between a thread and its agent instances. A parent sends `agent.message` and
 * `agent.answer` into the inbox of an instance. An instance sends `agent.ask` and `agent.progress` into the inbox of
 * its parent. The report of an instance is the end of the call of its parent. A run agent replies with `agent.message`
 * to a chat that wrote to it. Each of them reaches the model inside the `<from>` tag of {@link fromAgent}, which the
 * execution core of each system prompt explains one time.
 */

import { CALL_ITEM_PRIORITY } from "../background/kinds.js";
import type { InboxItem, ItemPayload } from "./items.js";
import type { KindEntry } from "./kinds.js";

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));

export type AgentItemKind = "agent.message" | "agent.answer" | "agent.ask" | "agent.progress";

/** The handle of a chat as an agent that it wrote to sees it: `chat-` and the first 8 characters of its thread id. */
export function chatHandleOf(threadId: string): string {
    return `chat-${threadId.replaceAll("-", "").slice(0, 8)}`;
}

export function isChatHandle(handle: string): boolean {
    return handle.startsWith("chat-");
}

/** A message between agents: the sender, the kind, and the generation of the sender. */
export type AgentMessageHead = { readonly from: string; readonly kind: string; readonly generation?: string };

/** A message from an agent, inside the `<from>` tag that the execution core of each system prompt explains. */
export function fromAgent(head: AgentMessageHead, body: string): string {
    const generation = head.generation === undefined ? "" : ` generation="${head.generation}"`;
    return `<from agent="${head.from}" kind="${head.kind}"${generation}>\n${body}\n</from>`;
}

/** The text of an item from an agent, with the sender and the generation of its payload. */
export function fromAgentItem(item: Pick<InboxItem, "payload">, kind: string, body: string): string {
    return fromAgent({ from: textOf(item.payload.from), kind, generation: textOf(item.payload.generation) }, body);
}

/** The result of a call that ran a turn of an agent, as the end of the call gives it to the parent. */
export function agentReportSummary(from: string, generation: number, result: string): string {
    return fromAgent({ from, kind: "report", generation: String(generation) }, result);
}

function entry(fields: Omit<KindEntry, "audience" | "priority">): KindEntry {
    return { audience: "notification", priority: CALL_ITEM_PRIORITY, ...fields };
}

export const AGENT_KINDS: Readonly<Record<AgentItemKind, KindEntry>> = {
    "agent.message": entry({
        idOf: (payload) => `agent.message:${textOf(payload.instance)}:${textOf(payload.callId)}`,
        wakes: () => false,
        render: (item) =>
            isChatHandle(textOf(item.payload.to))
                ? fromAgentItem(item, "reply", textOf(item.payload.text))
                : fromAgent({ from: textOf(item.payload.from), kind: "message" }, textOf(item.payload.text)),
        // A message to a chat is the reply of an agent to the chat that wrote to it.
        display: (item) => ({
            title: isChatHandle(textOf(item.payload.to)) ? `${textOf(item.payload.from)} replied` : `Message to ${textOf(item.payload.to)}`,
            detail: textOf(item.payload.text),
        }),
    }),
    "agent.answer": entry({
        idOf: (payload) => `agent.answer:${textOf(payload.askId)}`,
        wakes: () => false,
        render: (item) => fromAgent({ from: textOf(item.payload.from), kind: "answer" }, textOf(item.payload.text)),
        display: (item) => ({ title: `Answer to ${textOf(item.payload.to)}`, detail: textOf(item.payload.text) }),
    }),
    "agent.ask": entry({
        idOf: (payload) => `agent.ask:${textOf(payload.askId)}`,
        wakes: () => true,
        render: (item) =>
            typeof item.payload.stepId === "string"
                ? fromAgentItem(item, "ask", textOf(item.payload.question)) +
                  `\nThe step ${textOf(item.payload.from)} waits for the answer. Decide it by the ladder of your prompt, and send the answer with send_to_agent to ${textOf(item.payload.from)}.`
                : fromAgentItem(item, "ask", textOf(item.payload.question)) +
                  `\nThe ${textOf(item.payload.from)} waits for the answer. Answer with send_to_agent to ${textOf(item.payload.from)} only from a fact that this conversation holds. ` +
                  "Otherwise put the question to the user, and send the answer of the user. A choice about the data or the method belongs to the user.",
        display: (item) => ({ title: `${textOf(item.payload.from)} asks`, detail: textOf(item.payload.question) }),
    }),
    "agent.progress": entry({
        idOf: (payload) => `agent.progress:${textOf(payload.instance)}:${textOf(payload.seq)}`,
        coalesceKeyOf: (payload) => `agent:${textOf(payload.instance)}:progress`,
        wakes: () => false,
        render: (item) => fromAgentItem(item, "progress", textOf(item.payload.text)),
        display: (item) => ({ title: `${textOf(item.payload.from)} works`, detail: textOf(item.payload.text) }),
    }),
};
