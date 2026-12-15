/**
 * The rows of a compaction that an older harness stored: an exchange message, a summary marker, and a drop marker.
 * This harness writes none of them, and it still reads each one.
 */

import type { ModelMessage } from "ai";

import {
    COMPACTION_EXCHANGE_KEY,
    COMPACTION_MARKER_KEY,
    HARNESS_PROVIDER_NAMESPACE,
    SYNTHETIC_MESSAGE_KEY,
    type CompactionMarker,
} from "../ai-sdk-message-storage.js";

export function markCompactionExchange(message: ModelMessage, id: string): ModelMessage {
    const existingOptions = message.providerOptions ?? {};
    return {
        ...message,
        providerOptions: {
            ...existingOptions,
            [HARNESS_PROVIDER_NAMESPACE]: { ...existingOptions[HARNESS_PROVIDER_NAMESPACE], [COMPACTION_EXCHANGE_KEY]: id },
        },
    };
}

function storedMarker(text: string, marker: CompactionMarker): ModelMessage {
    return {
        role: "user",
        content: text,
        providerOptions: { [HARNESS_PROVIDER_NAMESPACE]: { [SYNTHETIC_MESSAGE_KEY]: true, [COMPACTION_MARKER_KEY]: marker } },
    };
}

export function summaryMarkerMessage(summary: string, marker: Extract<CompactionMarker, { kind: "summary" }>): ModelMessage {
    return storedMarker(`[Conversation Summary]\n${summary}`, marker);
}

export function dropMarkerMessage(marker: Extract<CompactionMarker, { kind: "drop" }>): ModelMessage {
    return storedMarker("[Compaction Failed]", marker);
}
