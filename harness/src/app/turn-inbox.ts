/**
 * The inbox of a chat turn, as its loop takes it. The take at a step boundary is a durable step keyed by the run and
 * the step of the turn, thus a replay takes the same items. Each item becomes a message: a message of a person as a
 * user message with its author, and each other item as a synthetic message with the envelope of a notification. The
 * recorder of the turn puts the messages into the display, and the stream of the turn announces each user message
 * before the request that holds it.
 *
 * The preempt takes inside the step of a model call, before the first output part of the request. Its messages
 * reach the stream from the step, and they reach the recorder again through `adopt`, also on a replay.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import type { LanguageModelMiddleware, ModelMessage } from "ai";

import type { EventSource } from "../contracts/chat-events.js";
import { toChatFrame } from "../contracts/chat-frame.js";
import type { PromoteHub } from "../background/promote.js";
import type { InboxHub, InterruptHub } from "../inbox/hub.js";
import { takeItems, type InboxItem, type TakeKey } from "../inbox/items.js";
import { renderItems, type KindRegistry } from "../inbox/kinds.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { TurnStreamWriter } from "../loop/chat-stream.js";
import { preemptMiddleware } from "../loop/preempt.js";
import type { LoopInbox } from "../loop/run-loop.js";
import { contextRecordMessage, inboxItemMessage } from "../memory/ai-sdk-message-storage.js";
import type { ConversationDisplayRecorder } from "../memory/conversation-display-recorder.js";
import type { Connectable } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { formatTurnReferences, parseStoredTurnReferences } from "./turn-references.js";

export type TurnInboxDeps = {
    readonly pool: Querier & Connectable;
    readonly threadId: string;
    readonly turnId: string;
    /** The item of the message that opened the turn. The opening holds it already, thus a take marks it and shows nothing. */
    readonly openingItemId?: string;
    readonly registry: KindRegistry;
    readonly recorder: ConversationDisplayRecorder;
    readonly writer: TurnStreamWriter;
    readonly rootSource: EventSource;
    readonly hub: InboxHub;
    /** The promote of the calls of the turn. A take at a boundary ends it. */
    readonly promotes?: PromoteHub;
    /** The interrupts of the requests of the turn. Absent: no host can interrupt a request of the turn. */
    readonly interrupts?: InterruptHub;
};

export type TurnInbox = {
    /** The items that open a wake turn: one durable take before the first request, as the first messages of the turn. */
    takeOpening(): Promise<readonly ModelMessage[]>;
    /** The inbox of one run of the loop of the turn. A turn runs its loop again when items wait at its close. */
    forRun(run: number): LoopInbox;
    /** The preempt of each model request of the turn. */
    readonly preempt: LanguageModelMiddleware;
};

/** The step name of a take at a boundary. */
export const INBOX_TAKE_STEP = "chat-turn.inbox";

function authorOf(item: InboxItem): string | undefined {
    const author = item.payload.author;
    return typeof author === "string" ? author : undefined;
}

export function createTurnInbox(deps: TurnInboxDeps): TurnInbox {
    const messagesOf = (items: readonly InboxItem[]): ModelMessage[] => {
        const shown = items.filter((item) => item.id !== deps.openingItemId);
        const byId = new Map(shown.map((item) => [item.id, item]));
        return renderItems(deps.registry, shown).flatMap((rendered) => {
            const item = byId.get(rendered.itemId);
            const references = item !== undefined && !rendered.synthetic ? parseStoredTurnReferences(item.payload.references) : undefined;
            const message = inboxItemMessage({
                marker: { kind: rendered.kind, id: rendered.itemId, title: rendered.display.title, detail: rendered.display.detail },
                text: rendered.text,
                synthetic: rendered.synthetic,
                author: item === undefined ? undefined : authorOf(item),
                references,
            });
            return references === undefined
                ? [message]
                : [message, contextRecordMessage("turn-references", formatTurnReferences(references), { inboxItemId: rendered.itemId })];
        });
    };

    const take = async (key: TakeKey): Promise<InboxItem[]> => unwrapOrThrow(await takeItems(deps.pool, deps.threadId, key));

    const hub = deps.interrupts;
    const preempt = preemptMiddleware({
        wait: (signal) => deps.hub.wait(deps.turnId, signal),
        take: async (stepKey) => {
            // The message that caused the promote enters this request, thus the promote ends here too.
            deps.promotes?.clear(deps.turnId);
            return messagesOf(await take({ turnId: deps.turnId, step: `preempt:${stepKey}` }));
        },
        interrupts: hub === undefined ? undefined : (interrupt) => hub.register(deps.turnId, interrupt),
        announce: async (messages) => {
            // The step writes the frames to the stream before the request that holds the messages. The record of the step
            // holds the messages, and `adopt` gives them to the recorder on a replay.
            for (const event of deps.recorder.takeLater(messages)) {
                const frame = toChatFrame(event, deps.rootSource);
                if (frame !== null) await deps.writer.writeFromStep(frame);
            }
        },
    });

    return {
        preempt,
        async takeOpening() {
            const key: TakeKey = { turnId: deps.turnId, step: "opening" };
            const items = await DBOS.runStep(() => take(key), { name: INBOX_TAKE_STEP });
            return messagesOf(items);
        },
        forRun(run) {
            return {
                async take({ step }) {
                    // The promote holds until this boundary: the message that caused it enters the next request.
                    deps.promotes?.clear(deps.turnId);
                    const key: TakeKey = { turnId: deps.turnId, step: `${run}:${step}` };
                    const items = DBOS.isInWorkflow() ? await DBOS.runStep(() => take(key), { name: INBOX_TAKE_STEP }) : await take(key);
                    const messages = messagesOf(items);
                    for (const event of deps.recorder.takeLater(messages)) await deps.writer.emit(event);
                    return messages;
                },
                adopt(messages) {
                    deps.recorder.takeLater(messages);
                },
                superseded(length) {
                    deps.recorder.observe({ type: "text-superseded", length, source: deps.rootSource });
                },
            };
        },
    };
}
