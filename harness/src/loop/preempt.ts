/**
 * The preempt of a model request before its first output part. The middleware runs inside the durable step of the
 * model call. It starts the request and races its first output part against a message of the user. When the message
 * comes first, it aborts only that request, takes the messages in the step, and sends the request again with them.
 * The step then records one call: a custom part that carries the taken messages, and the parts of the second request.
 * A replay gives the same parts from the record, thus the loop puts the same messages into its transcript.
 *
 * After the first output part, the middleware stops to wait. A message then waits for the step boundary, unless the
 * host interrupts the request. An interrupt aborts the request at any point before its first tool call, and the step
 * gives an interrupt marker, the taken messages, and the parts of the next request. The marker is a part of the stream
 * of the model, thus the durable stream of the turn holds it in the order of the text that it removes.
 */

import type { LanguageModelV4Message, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { modelMessageSchema, type LanguageModelMiddleware, type ModelMessage } from "ai";
import { z } from "zod";

import { parseJsonAs } from "../lib/parse-json.js";
import { HARNESS_PROVIDER_NAMESPACE } from "../memory/ai-sdk-message-storage.js";

/** The kind of the custom part that carries the messages that a preempt took. */
export const PREEMPT_PART_KIND = "cortex.preempt";

/**
 * The media type of the file part that marks an interrupt. Its data is the length of the text that the interrupt
 * removes, in UTF-16 code units. A custom part does not reach the durable stream of the turn, and a file part does.
 */
export const INTERRUPT_MEDIA_TYPE = "application/vnd.cortex.interrupt";

/** The length that an interrupt marker removes, from the decimal text of its data, or `undefined` for another part. */
export function interruptLengthOf(mediaType: string, text: string): number | undefined {
    if (mediaType !== INTERRUPT_MEDIA_TYPE) return undefined;
    const length = Number(text);
    return Number.isInteger(length) && length >= 0 ? length : 0;
}

/** The marker part of an interrupt that removes `length` code units of text. */
function interruptMarker(length: number): LanguageModelV4StreamPart {
    return { type: "file", mediaType: INTERRUPT_MEDIA_TYPE, data: { type: "data", data: Buffer.from(String(length)).toString("base64") } };
}

const PreemptMessagesSchema = z.array(modelMessageSchema);

export type PreemptOptions = {
    /** Resolves when a message of the user arrives for the turn. The signal ends the wait. */
    readonly wait: (signal: AbortSignal) => Promise<void>;
    /** Take the messages of the turn for the step. The same key gives the same messages again. */
    readonly take: (stepKey: string) => Promise<readonly ModelMessage[]>;
    /** Announce the taken messages to the stream of the turn, before the second request starts. */
    readonly announce: (messages: readonly ModelMessage[]) => Promise<void>;
    /**
     * Register the interrupt of the request in flight. The function that the registration gets gives `false` when the
     * request cannot stop, because it gave a tool call. The registration gives its removal.
     */
    readonly interrupts?: (interrupt: () => boolean) => () => void;
};

/** A part after which an interrupt cannot stop the request, because the SDK runs the tool of a call that the step gave. */
const isToolPart = (part: LanguageModelV4StreamPart): boolean =>
    part.type === "tool-input-start" || part.type === "tool-call" || part.type === "tool-result" || part.type === "tool-approval-request";

const isOutput = (part: LanguageModelV4StreamPart): boolean => part.type !== "stream-start" && part.type !== "response-metadata";

/** The request form of a taken message. A taken message is a user message with text. Its options stay, because the middleware after this one decides a record by them. */
function promptMessageOf(message: ModelMessage): LanguageModelV4Message[] {
    if (message.role !== "user") return [];
    const text = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return [{ role: "user", content: [{ type: "text", text }], providerOptions: message.providerOptions }];
}

/** The messages that a preempt took, from a custom part of a step, or `undefined` for each other part. */
export function preemptedMessagesOf(part: { readonly type: string; readonly kind?: string; readonly providerMetadata?: unknown }): ModelMessage[] | undefined {
    if (part.type !== "custom" || part.kind !== PREEMPT_PART_KIND) return undefined;
    const metadata = z.object({ [HARNESS_PROVIDER_NAMESPACE]: z.object({ messages: PreemptMessagesSchema }) }).safeParse(part.providerMetadata);
    return metadata.success ? metadata.data[HARNESS_PROVIDER_NAMESPACE].messages : undefined;
}

/**
 * Gives the messages that a preempt took to `observe`, also on a replay. It wraps the durable step of the call, and the
 * SDK reads a tool call only after the parts before it passed here. Thus a tool of the reply finds the messages.
 */
export function preemptedMiddleware(observe: (messages: readonly ModelMessage[]) => void): LanguageModelMiddleware {
    return {
        specificationVersion: "v4",
        wrapStream: async ({ doStream }) => {
            const { stream, ...rest } = await doStream();
            const observed = stream.pipeThrough(
                new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
                    transform(part, controller) {
                        const messages = preemptedMessagesOf(part);
                        if (messages !== undefined) observe(messages);
                        controller.enqueue(part);
                    },
                }),
            );
            return { ...rest, stream: observed };
        },
    };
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
            const allTaken = [...taken];
            let current = attempt;
            let rest = reader;
            // The state of the request in flight that an interrupt reads: its shown text, its open parts, and its tool calls.
            let shown = 0;
            const openParts = new Map<string, "text" | "reasoning">();
            let interruptible = true;
            const track = (part: LanguageModelV4StreamPart): void => {
                if (part.type === "text-delta") shown += part.delta.length;
                if (part.type === "text-start" || part.type === "reasoning-start") openParts.set(part.id, part.type === "text-start" ? "text" : "reasoning");
                if (part.type === "text-end" || part.type === "reasoning-end") openParts.delete(part.id);
                // The SDK runs the tool of a call that the step gave, and a finished request has a complete reply.
                if (isToolPart(part) || part.type === "finish" || part.type === "error") interruptible = false;
            };
            for (const part of head) track(part);
            let interrupted: () => void = () => undefined;
            let interruption = new Promise<"interrupt">((resolve) => (interrupted = () => resolve("interrupt")));
            const unregister = options.interrupts?.(() => {
                if (!interruptible) return false;
                interrupted();
                return true;
            });
            let interrupts = 0;
            /** Stop the request in flight, take the messages, and start the next request with them. */
            const restart = async (controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>): Promise<void> => {
                current.abort(new DOMException("The host interrupted the request.", "AbortError"));
                void Promise.resolve(rest?.cancel()).catch(() => undefined);
                for (const [id, kind] of openParts) controller.enqueue({ type: kind === "text" ? "text-end" : "reasoning-end", id });
                controller.enqueue(interruptMarker(shown));
                // The announce writes the taken messages from the step, apart from the model stream, thus a reader can
                // get them before or after the marker. Both orders fold to the same display.
                interrupts += 1;
                const more = await options.take(`${stepKey}:interrupt:${interrupts}`);
                if (more.length > 0) {
                    await options.announce(more);
                    controller.enqueue({
                        type: "custom",
                        kind: PREEMPT_PART_KIND,
                        providerMetadata: { [HARNESS_PROVIDER_NAMESPACE]: { messages: parseJsonAs(JSON.stringify(more), z.json()) } },
                    });
                }
                allTaken.push(...more);
                current = new AbortController();
                const again = await model.doStream({
                    ...params,
                    prompt: [...params.prompt, ...allTaken.flatMap(promptMessageOf)],
                    abortSignal: outer === undefined ? current.signal : AbortSignal.any([outer, current.signal]),
                });
                rest = again.stream.getReader();
                shown = 0;
                openParts.clear();
                interruptible = true;
                interruption = new Promise<"interrupt">((resolve) => (interrupted = () => resolve("interrupt")));
            };
            return {
                ...opened,
                stream: new ReadableStream<LanguageModelV4StreamPart>({
                    start(controller) {
                        for (const part of head) controller.enqueue(part);
                    },
                    async pull(controller) {
                        try {
                            for (;;) {
                                if (rest === undefined) {
                                    unregister?.();
                                    controller.close();
                                    return;
                                }
                                const next = await Promise.race([rest.read(), interruption]);
                                if (next === "interrupt") {
                                    await restart(controller);
                                    continue;
                                }
                                if (next.done) {
                                    unregister?.();
                                    controller.close();
                                    return;
                                }
                                track(next.value);
                                controller.enqueue(next.value);
                                return;
                            }
                        } catch (error) {
                            // A failed request cannot stop again, thus a later interrupt of the turn finds no request.
                            unregister?.();
                            throw error;
                        }
                    },
                    cancel: () => {
                        unregister?.();
                        return rest?.cancel().catch(() => undefined);
                    },
                }),
            };
        },
    };
}
