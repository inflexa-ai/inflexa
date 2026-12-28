/** The model that wrote each part of a reply, read from the stream of the reply and its record alike. */

import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

import { cleanFreeText, isAllDigits } from "../lib/text.js";
import type { AnsweredBy } from "../provenance/answered-by.js";
import { fallbackModelOf, fallbackTargetOf, isFallbackPart } from "../providers/ai-sdk.js";

/** A provider can add a date to the id of a model, for example `-20260101` or `-2026-01-01`. It is no other model. */
function isModel(asked: string, answered: string): boolean {
    if (answered === asked) return true;
    if (!answered.startsWith(`${asked}-`)) return false;
    const date = answered.slice(asked.length + 1);
    const digits = date.length === 10 && date[4] === "-" && date[7] === "-" ? date.replaceAll("-", "") : date;
    return digits.length === 8 && isAllDigits(digits);
}

const MAX_MODEL_ID_CHARS = 200;

/** A host can configure `vendor/model`, and a provider can answer with either form and with each character. */
function recordedId(id: string): string {
    return cleanFreeText(id.slice(id.lastIndexOf("/") + 1), MAX_MODEL_ID_CHARS);
}

function answeredBy(answeredId: string | null, askedId: string): AnsweredBy {
    const model = answeredId === null ? "" : recordedId(answeredId);
    if (model === "") return { model: null };
    const askedModel = recordedId(askedId);
    return isModel(askedModel, model) ? { model } : { model, askedModel };
}

export type ReplyModelsOpts = {
    /** Receives the model of each tool call before the call runs. */
    readonly onCall?: (toolCallId: string, by: AnsweredBy) => void;
    /** Receives each model that wrote a part of the reply, in order. The end of the reply waits for it. */
    readonly onReply?: (models: readonly AnsweredBy[]) => Promise<void>;
};

/**
 * Names the models of a reply. A provider can move a reply to another model in the middle, and the mark of the move
 * stands before the parts of the next model. A reply that another model wrote from its start can have no mark: only its
 * `finish` part names that model, and the SDK starts no call before that part.
 */
export function replyModelsMiddleware(asked: string, { onCall, onReply }: ReplyModelsOpts): LanguageModelMiddleware {
    return {
        specificationVersion: "v4",
        wrapStream: async ({ doStream }) => {
            const { stream, ...rest } = await doStream();
            let model: string | null = null;
            let moved = false;
            const calls: string[] = [];
            let wrote: (string | null)[] = [];
            const writes = (): void => {
                if (wrote.length === 0 || wrote.at(-1) !== model) wrote.push(model);
            };
            const observed = stream.pipeThrough(
                new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
                    async transform(part, controller) {
                        switch (part.type) {
                            case "response-metadata":
                                if (!moved && part.modelId !== undefined && part.modelId !== "") model = part.modelId;
                                break;
                            case "finish": {
                                const served = fallbackModelOf(part.providerMetadata);
                                if (served !== undefined && !moved) {
                                    model = served === "" ? null : served;
                                    for (const id of calls) onCall?.(id, answeredBy(model, asked));
                                    wrote = wrote.length === 0 ? [] : [model];
                                }
                                await onReply?.(wrote.map((id) => answeredBy(id, asked)));
                                break;
                            }
                            case "custom":
                                if (!isFallbackPart(part)) break;
                                moved = true;
                                model = fallbackTargetOf(part) ?? null;
                                break;
                            case "tool-call":
                                calls.push(part.toolCallId);
                                onCall?.(part.toolCallId, answeredBy(model, asked));
                                writes();
                                break;
                            case "text-delta":
                            case "reasoning-delta":
                                writes();
                                break;
                            default:
                        }
                        controller.enqueue(part);
                    },
                }),
            );
            return { ...rest, stream: observed };
        },
    };
}
