/**
 * The texts of a background call: the placeholder that the model reads as the result of a promoted call, and the
 * entries of the kind registry for the end of a call. The texts give the short id of the call, because the full id
 * holds the turn id and the call id.
 */

import { z } from "zod";

import type { ItemPayload } from "../inbox/items.js";
import type { KindEntry } from "../inbox/kinds.js";
import type { ChatDataPart } from "../loop/types.js";
import { parseJsonAs } from "../lib/parse-json.js";

/** The priority of the end of a background call: after the messages of a person in the same take. */
export const CALL_ITEM_PRIORITY = 1;

/** The placeholder of a promoted in-memory call. It never changes, thus the transcript stays append-only. */
export function placeholderText(tool: string, shortId: string): string {
    return (
        `${tool} continues in the background as the call ${shortId}. Its result comes later as a message "[call ${shortId} done]". ` +
        `If the server restarts first, the message is "[call ${shortId} interrupted]" and the work has no result. ` +
        `Do not call ${tool} again for the same input, do not poll, and do not guess the result.`
    );
}

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));

const CallPartsSchema = z.array(z.object({ type: z.templateLiteral(["data-", z.string()]), data: z.json() }));

/** The display parts of the end of a call as the `parts` of its item, or `undefined` for none. */
export function callPartsPayloadOf(parts: readonly ChatDataPart[] | undefined): ItemPayload[string] | undefined {
    if (parts === undefined || parts.length === 0) return undefined;
    return parseJsonAs(JSON.stringify(parts.map(({ type, data }) => ({ type, data }))), z.json());
}

/** The display parts that the end item of a call carries for the turn that takes it. */
export function callPartsOf(item: { readonly payload: ItemPayload }): ChatDataPart[] {
    const parts = CallPartsSchema.safeParse(item.payload.parts);
    return parts.success ? parts.data : [];
}

/** The kinds of the end of a background call. The id of each item derives from the id of the call. */
export type CallEndKind = "call.done" | "call.failed" | "call.canceled" | "call.interrupted";

export function callItemId(kind: CallEndKind, callId: string): string {
    return `${kind}:${callId}`;
}

function callEntry(kind: CallEndKind, entry: Pick<KindEntry, "wakes" | "render" | "display">): KindEntry {
    return { audience: "notification", idOf: (payload) => callItemId(kind, textOf(payload.callId)), priority: CALL_ITEM_PRIORITY, ...entry };
}

export const CALL_KINDS: Readonly<Record<CallEndKind, KindEntry>> = {
    "call.done": callEntry("call.done", {
        wakes: () => true,
        render: (item) => `[call ${textOf(item.payload.shortId)} done] ${textOf(item.payload.tool)} finished. Result: ${textOf(item.payload.summary)}`,
        display: (item) => ({ title: `${textOf(item.payload.tool)} finished`, detail: textOf(item.payload.summary) }),
    }),
    "call.failed": callEntry("call.failed", {
        wakes: () => true,
        render: (item) => `[call ${textOf(item.payload.shortId)} failed] ${textOf(item.payload.tool)} failed: ${textOf(item.payload.error)}`,
        display: (item) => ({ title: `${textOf(item.payload.tool)} failed`, detail: textOf(item.payload.error) }),
    }),
    "call.canceled": callEntry("call.canceled", {
        // A stop of a person needs no answer. A call that passed its time limit wakes the thread, because nobody saw it end.
        wakes: (payload) => payload.reason === "deadline",
        render: (item) =>
            item.payload.reason === "deadline"
                ? `[call ${textOf(item.payload.shortId)} canceled] ${textOf(item.payload.tool)} passed its time limit and was stopped. It has no result.`
                : `[call ${textOf(item.payload.shortId)} canceled] The user stopped ${textOf(item.payload.tool)}. It has no result.`,
        display: (item) => ({ title: `${textOf(item.payload.tool)} stopped` }),
    }),
    "call.interrupted": callEntry("call.interrupted", {
        wakes: () => false,
        render: (item) =>
            `[call ${textOf(item.payload.shortId)} interrupted] ${textOf(item.payload.tool)} stopped because the server restarted. It has no result. Call it again if you still need it.`,
        display: (item) => ({ title: `${textOf(item.payload.tool)} interrupted` }),
    }),
};
