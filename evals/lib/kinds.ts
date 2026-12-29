/** One item of the inbox, made and rendered through the kind registry of the harness, as the turn gives it to the model. */

import type { ItemPayload } from "@inflexa-ai/harness/inbox/items.js";
import { defaultKindRegistry, renderItems } from "@inflexa-ai/harness/inbox/kinds.js";
import { inboxItemMessage, syntheticUserMessage } from "@inflexa-ai/harness/memory/ai-sdk-message-storage.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";

declare const fromRegistry: unique symbol;
/** An item that the kind registry of the harness rendered. A case cannot write one by hand. */
export type RenderedItem = LoopMessage & { readonly [fromRegistry]: true };

/** `count` is the number of coalesced puts. */
export function inboxItem(kind: string, source: string, payload: ItemPayload, count = 1): RenderedItem {
    const registry = defaultKindRegistry();
    const input = registry.itemOf(kind, { threadId: "thread-1", source, payload });
    const [rendered] = renderItems(registry, [{ ...input, seq: 1, count }]);
    if (rendered === undefined) throw new Error(`the registry rendered no ${kind} item`);
    return inboxItemMessage({
        marker: { kind: rendered.kind, id: rendered.itemId, title: rendered.display.title, detail: rendered.display.detail },
        text: rendered.text,
        synthetic: rendered.synthetic,
        // The brand exists only in the types, and this message comes from the registry.
    }) as RenderedItem;
}

/** One item as an agent instance takes it (a planner, a run agent): the text of its kind, with no envelope of a notification. A chat takes {@link inboxItem}. */
export function instanceItem(kind: string, source: string, payload: ItemPayload, count = 1): LoopMessage {
    const registry = defaultKindRegistry();
    const entry = registry.entryOf(kind);
    if (entry === undefined) throw new Error(`the registry holds no kind ${kind}`);
    return syntheticUserMessage(entry.render({ ...registry.itemOf(kind, { threadId: "thread-1", source, payload }), seq: 1, count }));
}
