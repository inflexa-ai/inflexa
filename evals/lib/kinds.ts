/** One item of the inbox, made and rendered through the kind registry of the harness, as the turn gives it to the model. */

import type { ItemPayload } from "@inflexa-ai/harness/inbox/items.js";
import { defaultKindRegistry, renderItems } from "@inflexa-ai/harness/inbox/kinds.js";
import { inboxItemMessage } from "@inflexa-ai/harness/memory/ai-sdk-message-storage.js";
import type { LoopMessage } from "@inflexa-ai/harness/loop/types.js";

/** `count` is the number of coalesced puts. */
export function inboxItem(kind: string, source: string, payload: ItemPayload, count = 1): LoopMessage {
    const registry = defaultKindRegistry();
    const input = registry.itemOf(kind, { threadId: "thread-1", source, payload });
    const [rendered] = renderItems(registry, [{ ...input, seq: 1, count }]);
    if (rendered === undefined) throw new Error(`the registry rendered no ${kind} item`);
    return inboxItemMessage({
        marker: { kind: rendered.kind, id: rendered.itemId, title: rendered.display.title, detail: rendered.display.detail },
        text: rendered.text,
        synthetic: rendered.synthetic,
    });
}
