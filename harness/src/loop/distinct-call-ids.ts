/**
 * An id of its own for each tool call of a conversation.
 *
 * The provider makes the id of a call, and some model servers give one id again, for example from a counter that starts again when
 * the client shortens its history. The harness makes durable names from the id: the step of a call, the workflow of a
 * sub-agent, and the kept text of an output. Thus a second call with the id of an earlier one would get the work of that one.
 */

import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

import type { LoopMessage } from "./types.js";

/** The ids of the calls of a transcript. A call of a cut reply counts too, because a provider can refuse a request with one id two times. */
function idsOfCalls(transcript: readonly LoopMessage[]): Set<string> {
    const ids = new Set<string>();
    for (const { content } of transcript) {
        if (typeof content === "string") continue;
        for (const part of content) if (part.type === "tool-call") ids.add(part.toolCallId);
    }
    return ids;
}

const isDigit = (char: string): boolean => char >= "0" && char <= "9";

/** The id after `id`. A number at its end counts on, because a model server can read the form of an id, for example `functions.act:0`. */
function idAfter(id: string): string {
    let start = id.length;
    while (isDigit(id.charAt(start - 1))) start -= 1;
    return start === id.length ? `${id}-2` : `${id.slice(0, start)}${String(BigInt(id.slice(start)) + 1n)}`;
}

/**
 * Renames a call whose id a call of `transcript`, a call of the same reply, or `alsoTaken` has. It wraps the durable step of the model call,
 * thus the checkpoint holds the id of the provider. A replay builds the same transcript, also with a cut reply, thus it gives the same names.
 *
 * The checkpoint holds the complete calls in their order, and not the order in which their inputs started. Thus only a complete call gets
 * a name, and the parts of an input go no further. The durable step wrote them to the live stream before.
 */
export function distinctCallIdsMiddleware(transcript: () => readonly LoopMessage[], alsoTaken: ReadonlySet<string>): LanguageModelMiddleware {
    return {
        specificationVersion: "v4",
        wrapStream: async ({ doStream }) => {
            const { stream, ...rest } = await doStream();
            const taken = idsOfCalls(transcript());
            // The name of the last call with each id of the provider.
            const names = new Map<string, string>();
            const renamed = stream.pipeThrough(
                new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
                    transform(part, controller) {
                        switch (part.type) {
                            case "tool-input-start":
                            case "tool-input-delta":
                            case "tool-input-end":
                                return;
                            case "tool-call": {
                                let name = part.toolCallId;
                                while (taken.has(name) || alsoTaken.has(name)) name = idAfter(name);
                                taken.add(name);
                                names.set(part.toolCallId, name);
                                controller.enqueue({ ...part, toolCallId: name });
                                return;
                            }
                            case "tool-result":
                            case "tool-approval-request":
                                controller.enqueue({ ...part, toolCallId: names.get(part.toolCallId) ?? part.toolCallId });
                                return;
                            default:
                                controller.enqueue(part);
                        }
                    },
                }),
            );
            return { ...rest, stream: renamed };
        },
    };
}
