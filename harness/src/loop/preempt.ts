/**
 * The preempt of a model request before its first output part. The middleware runs inside the durable step of the
 * model call. It starts the request and races its first output part against a message of the user. When the message
 * comes first, it aborts only that request, takes the messages in the step, and sends the request again with them.
 * The step then records one call: a custom part that carries the taken messages, and the parts of the second request.
 * A replay gives the same parts from the record, thus the loop puts the same messages into its transcript.
 *
 * After the first output part, the middleware stops to wait. A message then waits for the step boundary.
 */

import type { LanguageModelV4Message, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { modelMessageSchema, type LanguageModelMiddleware, type ModelMessage } from "ai";
import { z } from "zod";

import { parseJsonAs } from "../lib/parse-json.js";
import { HARNESS_PROVIDER_NAMESPACE } from "../memory/ai-sdk-message-storage.js";

/** The kind of the custom part that carries the messages that a preempt took. */
export const PREEMPT_PART_KIND = "cortex.preempt";

const PreemptMessagesSchema = z.array(modelMessageSchema);

export type PreemptOptions = {
    /** Resolves when a message of the user arrives for the turn. The signal ends the wait. */
    readonly wait: (signal: AbortSignal) => Promise<void>;
    /** Take the messages of the turn for the step. The same key gives the same messages again. */
    readonly take: (stepKey: string) => Promise<readonly ModelMessage[]>;
    /** Announce the taken messages to the stream of the turn, before the second request starts. */
    readonly announce: (messages: readonly ModelMessage[]) => Promise<void>;
};

const isOutput = (part: LanguageModelV4StreamPart): boolean => part.type !== "stream-start" && part.type !== "response-metadata";

/** The request form of a taken message. A taken message is a user message with text. */
function promptMessageOf(message: ModelMessage): LanguageModelV4Message[] {
    if (message.role !== "user") return [];
    const text = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return [{ role: "user", content: [{ type: "text", text }] }];
}

/** The messages that a preempt took, from a custom part of a step, or `undefined` for each other part. */
export function preemptedMessagesOf(part: { readonly type: string; readonly kind?: string; readonly providerMetadata?: unknown }): ModelMessage[] | undefined {
    if (part.type !== "custom" || part.kind !== PREEMPT_PART_KIND) return undefined;
    const metadata = z.object({ [HARNESS_PROVIDER_NAMESPACE]: z.object({ messages: PreemptMessagesSchema }) }).safeParse(part.providerMetadata);
    return metadata.success ? metadata.data[HARNESS_PROVIDER_NAMESPACE].messages : undefined;
}

export function preemptMiddleware(options: PreemptOptions): LanguageModelMiddleware {
    return {
        specificationVersion: "v4",
        wrapStream: async ({ doStream, params, model }) => {
            if (!DBOS.isInStep()) return doStream();
            const stepKey = `${DBOS.workflowID ?? ""}:${String(DBOS.stepID ?? "")}`;
            const stopWaiting = new AbortController();
            // The wait starts before the request, thus a message during the open of the request is not missed.
            const preempted = options.wait(stopWaiting.signal).then(() => "preempt" as const);
            const outer = params.abortSignal;
            const attempt = new AbortController();
            const head: LanguageModelV4StreamPart[] = [];
            let taken: readonly ModelMessage[];
            let first: ReturnType<typeof model.doStream>;
            let opened: Awaited<ReturnType<typeof model.doStream>> | "preempt";
            let reader: ReadableStreamDefaultReader<LanguageModelV4StreamPart> | undefined;
            try {
                // A message that came after the boundary and before this step goes into the first request.
                taken = await options.take(stepKey);
                if (taken.length > 0) await options.announce(taken);
                first = model.doStream({
                    ...params,
                    prompt: [...params.prompt, ...taken.flatMap(promptMessageOf)],
                    abortSignal: outer === undefined ? attempt.signal : AbortSignal.any([outer, attempt.signal]),
                });
                // The open of a request can wait for its first output part, thus the race starts before the open ends.
                opened = await Promise.race([first, preempted]);
                reader = opened === "preempt" ? undefined : opened.stream.getReader();
                while (opened !== "preempt" && reader !== undefined) {
                    const next = await Promise.race([reader.read(), preempted]);
                    if (next === "preempt") {
                        opened = "preempt";
                        break;
                    }
                    if (next.done) break;
                    head.push(next.value);
                    if (isOutput(next.value)) break;
                }
            } finally {
                // The wait ends with the race, also when the request throws before its first part.
                stopWaiting.abort();
            }
            if (opened === "preempt") {
                attempt.abort(new DOMException("A message of the user preempted the request.", "AbortError"));
                const cut = reader;
                void Promise.resolve(cut === undefined ? first.then((result) => result.stream.cancel()) : cut.cancel()).catch(() => undefined);
                // The same key gives the messages of the first take again, with the new ones.
                taken = await options.take(stepKey);
                await options.announce(taken);
                const again = await model.doStream({ ...params, prompt: [...params.prompt, ...taken.flatMap(promptMessageOf)] });
                head.length = 0;
                reader = again.stream.getReader();
                opened = again;
            }
            if (taken.length > 0) {
                head.unshift({
                    type: "custom",
                    kind: PREEMPT_PART_KIND,
                    providerMetadata: { [HARNESS_PROVIDER_NAMESPACE]: { messages: parseJsonAs(JSON.stringify(taken), z.json()) } },
                });
            }
            const rest = reader;
            return {
                ...opened,
                stream: new ReadableStream<LanguageModelV4StreamPart>({
                    start(controller) {
                        for (const part of head) controller.enqueue(part);
                    },
                    async pull(controller) {
                        if (rest === undefined) {
                            controller.close();
                            return;
                        }
                        const next = await rest.read();
                        if (next.done) controller.close();
                        else controller.enqueue(next.value);
                    },
                    cancel: () => rest?.cancel().catch(() => undefined),
                }),
            };
        },
    };
}
