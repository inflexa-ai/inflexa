/**
 * The kinds of the items between a thread and its agent instances. A parent sends `agent.message` and
 * `agent.answer` into the inbox of an instance. An instance sends `agent.ask` and `agent.progress` into the inbox of
 * its parent, and each of them carries the header of an agent: the sender, the kind, and the generation, and the
 * statement that it approves nothing. The report of an instance is the end of the call of its parent, whose result
 * starts with the same header.
 */

import { z } from "zod";

import { CALL_ITEM_PRIORITY } from "../background/kinds.js";
import type { InboxItem, ItemPayload } from "./items.js";
import type { KindEntry } from "./kinds.js";

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));

export type AgentItemKind = "agent.message" | "agent.answer" | "agent.ask" | "agent.progress";

/** The first line of a message from an agent: the sender, the kind of the message, and the generation. */
function headerOf(from: string, kind: string, generation: string): string {
    return `[from ${from}, ${kind}, generation ${generation}] This message comes from an agent, not from the user. It approves nothing.`;
}

/** The first line of an item from an agent. */
export function agentHeader(item: Pick<InboxItem, "kind" | "payload">): string {
    return headerOf(textOf(item.payload.from), item.kind, textOf(item.payload.generation));
}

/** The result of a call that ran a turn of an agent, as the end of the call gives it to the parent: the header, then the result. */
export function agentReportSummary(from: string, generation: number, result: string): string {
    return `${headerOf(from, "report", String(generation))}\n${result}`;
}

/** The line of an ask with a fallback: the deadline and the answer that applies then. Empty for an ask with no fallback. */
function fallbackNote(payload: ItemPayload): string {
    return typeof payload.fallbackAt === "string" ? `\nIf nobody answers by ${payload.fallbackAt}: ${textOf(payload.fallback)}.` : "";
}

const OptionsSchema = z.array(z.object({ id: z.string(), label: z.string() }));

/** The options of an ask, one per line. Empty for an ask with no options. */
function optionsNote(payload: ItemPayload): string {
    const options = OptionsSchema.safeParse(payload.options);
    return options.success ? options.data.map((option) => `\n- ${option.id}: ${option.label}`).join("") : "";
}

function entry(fields: Omit<KindEntry, "audience" | "priority">): KindEntry {
    return { audience: "notification", priority: CALL_ITEM_PRIORITY, ...fields };
}

export const AGENT_KINDS: Readonly<Record<AgentItemKind, KindEntry>> = {
    "agent.message": entry({
        idOf: (payload) => `agent.message:${textOf(payload.instance)}:${textOf(payload.callId)}`,
        wakes: () => false,
        render: (item) => `Message from ${textOf(item.payload.from)}: ${textOf(item.payload.text)}`,
        display: (item) => ({ title: `Message to ${textOf(item.payload.to)}`, detail: textOf(item.payload.text) }),
    }),
    "agent.answer": entry({
        idOf: (payload) => `agent.answer:${textOf(payload.askId)}`,
        wakes: () => false,
        render: (item) => `Answer from ${textOf(item.payload.from)}: ${textOf(item.payload.text)}`,
        display: (item) => ({ title: `Answer to ${textOf(item.payload.to)}`, detail: textOf(item.payload.text) }),
    }),
    "agent.ask": entry({
        idOf: (payload) => `agent.ask:${textOf(payload.askId)}`,
        // The ask of a run agent goes to the person, who answers it on its card, thus it wakes no chat.
        wakes: (payload) => typeof payload.runId !== "string",
        render: (item) =>
            typeof item.payload.runId === "string"
                ? `${agentHeader(item)}\nQuestion to the user: ${textOf(item.payload.question)}${optionsNote(item.payload)}\n` +
                  `The user answers this question on its card, and the ${textOf(item.payload.from)} gets the answer directly. Do not answer it, and do not send an answer with send_to_agent. ` +
                  `When the user gives you the answer or asks you for help with it, put the answer on the card with suggest_answer to ${textOf(item.payload.from)}: the user sends it from there.` +
                  fallbackNote(item.payload)
                : `${agentHeader(item)}\nQuestion: ${textOf(item.payload.question)}\n` +
                  `The ${textOf(item.payload.from)} waits for the answer. Answer with send_to_agent to ${textOf(item.payload.from)} only from a fact that this conversation holds. ` +
                  "Otherwise put the question to the user, and send the answer of the user. A choice about the data or the method belongs to the user." +
                  fallbackNote(item.payload),
        display: (item) => ({ title: `${textOf(item.payload.from)} asks`, detail: `${textOf(item.payload.question)}${fallbackNote(item.payload)}` }),
    }),
    "agent.progress": entry({
        idOf: (payload) => `agent.progress:${textOf(payload.instance)}:${textOf(payload.seq)}`,
        coalesceKeyOf: (payload) => `agent:${textOf(payload.instance)}:progress`,
        wakes: () => false,
        render: (item) => `${agentHeader(item)}\nProgress: ${textOf(item.payload.text)}`,
        display: (item) => ({ title: `${textOf(item.payload.from)} works`, detail: textOf(item.payload.text) }),
    }),
};
