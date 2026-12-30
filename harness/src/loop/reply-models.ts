/** The model that wrote each part of a reply, read from the stream of the reply and its record alike. */

import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";
import { z } from "zod";

import { cleanFreeText, isAllDigits } from "../lib/text.js";
import { HARNESS_PROVIDER_NAMESPACE } from "../memory/ai-sdk-message-storage.js";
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
const SLUG_FIRST = "abcdefghijklmnopqrstuvwxyz0123456789";
const SLUG_CHARS = `${SLUG_FIRST}._-`;

/** A host can configure `vendor/model`, and a provider can answer with either form and with each character. */
function recordedId(id: string): string | undefined {
    return cleanFreeText(id.slice(id.lastIndexOf("/") + 1), MAX_MODEL_ID_CHARS) || undefined;
}

const ReplyAttributionSchema = z.strictObject({
    askedModel: z.string().transform(recordedId).optional().catch(undefined),
    provider: z
        .string()
        .min(1)
        .max(MAX_MODEL_ID_CHARS)
        .refine((value) => SLUG_FIRST.includes(value.charAt(0)) && Array.from(value).every((char) => SLUG_CHARS.includes(char)))
        .optional()
        .catch(undefined),
});
type ReplyAttribution = z.infer<typeof ReplyAttributionSchema>;
type FinishPart = Extract<LanguageModelV4StreamPart, { type: "finish" }>;

/** The harness reserves its namespace on the finish part for the attribution that DBOS checkpoints. */
export function recordReplyModelsMiddleware(askedModel: string, provider: string | undefined, onReply: ReplyModelsOpts["onReply"]): LanguageModelMiddleware {
    const attribution = ReplyAttributionSchema.parse({ askedModel, provider });
    return replyModelsMiddleware({
        onReply,
        finish: (part) => ({
            attribution,
            part: { ...part, providerMetadata: { ...part.providerMetadata, [HARNESS_PROVIDER_NAMESPACE]: { reply: attribution } } },
        }),
    });
}

/** Read the finish part outside the model step. The SDK must not receive the harness metadata. */
export function readReplyModelsMiddleware(onCall: NonNullable<ReplyModelsOpts["onCall"]>): LanguageModelMiddleware {
    return replyModelsMiddleware({
        onCall,
        finish: (part) => {
            const { [HARNESS_PROVIDER_NAMESPACE]: harness, ...providerMetadata } = part.providerMetadata ?? {};
            return {
                attribution: ReplyAttributionSchema.safeParse(harness?.reply).data,
                part: harness === undefined ? part : { ...part, providerMetadata: Object.keys(providerMetadata).length === 0 ? undefined : providerMetadata },
            };
        },
    });
}

function answeredBy(answeredId: string | null, attribution: ReplyAttribution | undefined): AnsweredBy {
    const model = answeredId === null ? undefined : recordedId(answeredId);
    if (model === undefined) return { model: null };
    const { askedModel, provider } = attribution ?? {};
    const by = askedModel === undefined || isModel(askedModel, model) ? { model } : { model, askedModel };
    return provider === undefined ? by : { ...by, provider };
}

type ReplyModelsOpts = {
    readonly onCall?: (toolCallId: string, by: AnsweredBy) => void;
    /** Receives each model that wrote a part of the reply, in order. The end of the reply waits for it. */
    readonly onReply?: (models: readonly AnsweredBy[]) => Promise<void>;
    readonly finish: (part: FinishPart) => { readonly attribution: ReplyAttribution | undefined; readonly part: FinishPart };
};

/**
 * Names the models of a reply. A provider can move a reply to another model in the middle, and the mark of the move
 * stands before the parts of the next model. A reply that another model wrote from its start can have no mark: only its
 * `finish` part names that model, and the SDK starts no call before that part.
 */
function replyModelsMiddleware({ onCall, onReply, finish }: ReplyModelsOpts): LanguageModelMiddleware {
    return {
        specificationVersion: "v4",
        wrapStream: async ({ doStream }) => {
            const { stream, ...rest } = await doStream();
            let model: string | null = null;
            let moved = false;
            const calls = new Map<string, string | null>();
            const wrote: (string | null)[] = [];
            const writes = (): void => {
                if (onReply !== undefined && (wrote.length === 0 || wrote.at(-1) !== model)) wrote.push(model);
            };
            const observed = stream.pipeThrough(
                new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
                    async transform(part, controller) {
                        switch (part.type) {
                            case "response-metadata":
                                if (!moved && part.modelId !== undefined && part.modelId !== "") model = part.modelId;
                                break;
                            case "finish": {
                                const result = finish(part);
                                const served = moved ? undefined : fallbackModelOf(result.part.providerMetadata);
                                for (const [id, modelAtCall] of calls) {
                                    onCall?.(id, answeredBy(served ?? modelAtCall, result.attribution));
                                }
                                const reply = served !== undefined && wrote.length > 0 ? [served] : wrote;
                                await onReply?.(reply.map((id) => answeredBy(id, result.attribution)));
                                part = result.part;
                                break;
                            }
                            case "custom":
                                if (!isFallbackPart(part)) break;
                                moved = true;
                                model = fallbackTargetOf(part) ?? null;
                                break;
                            case "tool-call":
                                if (onCall !== undefined) calls.set(part.toolCallId, model);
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
