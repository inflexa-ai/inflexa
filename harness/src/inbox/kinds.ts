/**
 * The kind registry of the inbox. Each kind has one entry: how an item of the kind is made (its id, its coalesce key,
 * its priority, its wake flag) and how it reads (the model text and the display descriptor). The turn renders each
 * item through the registry and never branches on a kind, thus a new kind needs only a new entry.
 */

import { CALL_KINDS } from "../background/kinds.js";
import { AGENT_KINDS } from "./agent-kinds.js";
import { RUN_KINDS } from "./run-items.js";
import { RUN_AGENT_KINDS } from "./run-agent-kinds.js";
import type { InboxItem, InboxItemInput, ItemPayload } from "./items.js";

/**
 * The first line of each notification. The model must not read a notification as a message of the user, and a
 * notification that opens a wake turn must not start work that nobody asked for. The model obeys this line before its system
 * prompt, thus the way past a blocker stands here.
 */
export const NOTIFICATION_ENVELOPE =
    "This is a system notification, not a message of the user. Answer in proportion to the conversation. If the result needs nothing more, say so in one or two sentences. Do not start new work that nobody asked for. When something stopped, end with what you can do about it, or with what the person can give. When in doubt, do less.";

/** How the display shows an item. */
export type ItemDisplay = { readonly title: string; readonly detail?: string };

export type KindEntry = {
    /** `user` for a message of a person. `notification` for each other kind, which the model gets with the envelope. */
    readonly audience: "user" | "notification";
    /** The dedupe rule: the id of an item from its payload. */
    readonly idOf: (payload: ItemPayload) => string;
    readonly coalesceKeyOf?: (payload: ItemPayload) => string;
    readonly priority: number;
    readonly wakes: (payload: ItemPayload) => boolean;
    readonly render: (item: InboxItem) => string;
    readonly display: (item: InboxItem) => ItemDisplay;
};

/** One item as the model reads it, with what the store and the display keep of it. */
export type RenderedItem = {
    readonly itemId: string;
    readonly kind: string;
    readonly text: string;
    /** True for a notification: the store marks its row as synthetic. */
    readonly synthetic: boolean;
    readonly display: ItemDisplay;
};

export type KindRegistry = {
    /** Add a kind, or replace the entry of a kind. */
    register(kind: string, entry: KindEntry): void;
    entryOf(kind: string): KindEntry | undefined;
    /** Make an item of a kind from its payload. Throws for a kind with no entry, which is a fault of the caller. */
    itemOf(
        kind: string,
        fields: { readonly threadId: string; readonly source: string; readonly payload: ItemPayload; readonly payloadRef?: string },
    ): InboxItemInput;
};

export function createKindRegistry(entries: Readonly<Record<string, KindEntry>> = {}): KindRegistry {
    const byKind = new Map<string, KindEntry>(Object.entries(entries));
    return {
        register(kind, entry) {
            byKind.set(kind, entry);
        },
        entryOf(kind) {
            return byKind.get(kind);
        },
        itemOf(kind, fields) {
            const entry = byKind.get(kind);
            if (entry === undefined) throw new Error(`The inbox kind "${kind}" has no entry in the registry.`);
            return {
                id: entry.idOf(fields.payload),
                threadId: fields.threadId,
                kind,
                source: fields.source,
                wake: entry.wakes(fields.payload),
                priority: entry.priority,
                coalesceKey: entry.coalesceKeyOf?.(fields.payload),
                payload: fields.payload,
                payloadRef: fields.payloadRef,
            };
        },
    };
}

function fallbackText(item: InboxItem): string {
    return `[${item.kind}] ${JSON.stringify(item.payload)}`;
}

/** The model text of each item, in the order of the items. */
export function renderItems(registry: KindRegistry, items: readonly InboxItem[]): RenderedItem[] {
    return items.map((item) => {
        const entry = registry.entryOf(item.kind);
        const body = entry === undefined ? fallbackText(item) : entry.render(item);
        const counted = item.count > 1 ? `${body}\n(This notification occurred ${item.count} times.)` : body;
        const synthetic = entry?.audience !== "user";
        return {
            itemId: item.id,
            kind: item.kind,
            text: synthetic ? `${NOTIFICATION_ENVELOPE}\n${counted}` : counted,
            synthetic,
            display: entry === undefined ? { title: item.kind } : entry.display(item),
        };
    });
}

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));

/** The priority of a user message: before each notification of the same take. */
export const USER_MESSAGE_PRIORITY = 0;

/** A message of a person. Its payload holds the id of the message, the sanitized text, and the author when known. */
export const userMessageKind: KindEntry = {
    audience: "user",
    idOf: (payload) => textOf(payload.messageId),
    priority: USER_MESSAGE_PRIORITY,
    wakes: () => true,
    render: (item) => textOf(item.payload.text),
    display: (item) => ({ title: textOf(item.payload.text) }),
};

/** The kinds that the harness defines. */
export function defaultKindRegistry(): KindRegistry {
    return createKindRegistry({ "user.message": userMessageKind, ...CALL_KINDS, ...RUN_KINDS, ...AGENT_KINDS, ...RUN_AGENT_KINDS });
}
