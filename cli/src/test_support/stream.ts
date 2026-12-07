import type { ChatFrame } from "@inflexa-ai/harness/contracts/index.js";
import { ok, type Result } from "neverthrow";

import type { ClientError } from "../client/api.ts";

/**
 * An `AsyncGenerator` that yields each item of `items` in order and then ends, for a test double of a
 * stream whose consumer type is `AsyncGenerator` (a chat turn, a conversation read).
 */
// oxlint-disable-next-line typescript/require-await -- an AsyncGenerator over a fixed list has nothing to await, and the consumer types require an AsyncGenerator
export async function* streamOf<T>(items: Iterable<T>): AsyncGenerator<T> {
    yield* items;
}

/**
 * The frame stream of one turn, for a test double of the chat route. Each frame is copied (`structuredClone`),
 * thus a later change of the frame by the sender cannot reach a queued frame. `send` resolves when the
 * reader asks for the next frame, which is after the consumer applied the frame: the generator yields the
 * frame, then calls `applied`. A test relies on that order to know that the hook applied what it sent.
 */
export function frameChannel(): {
    send: (frame: ChatFrame) => Promise<void>;
    close: () => void;
    frames: AsyncGenerator<Result<ChatFrame, ClientError>>;
} {
    return channelOf<ChatFrame>();
}

/** The {@link frameChannel} of any item: the events of the stream of a thread, for example. */
export function channelOf<T>(): {
    send: (frame: T) => Promise<void>;
    close: () => void;
    frames: AsyncGenerator<Result<T, ClientError>>;
} {
    const waiting: { frame: T; applied: () => void }[] = [];
    let closed = false;
    let wake: (() => void) | null = null;
    const notify = (): void => {
        const resume = wake;
        wake = null;
        resume?.();
    };
    async function* frames(): AsyncGenerator<Result<T, ClientError>> {
        for (;;) {
            const item = waiting.shift();
            if (item !== undefined) {
                // typecheck-disable-next-line must-use-result -- a yielded Result is consumed by the `for await` of the caller, which the rule cannot follow
                yield ok(item.frame);
                item.applied();
                continue;
            }
            if (closed) return;
            await new Promise<void>((resolve) => {
                wake = resolve;
            });
        }
    }
    return {
        send: (frame) =>
            new Promise<void>((applied) => {
                waiting.push({ frame: structuredClone(frame), applied });
                notify();
            }),
        close: () => {
            closed = true;
            notify();
        },
        frames: frames(),
    };
}

/** The size of each chunk of filler that {@link countedBody} gives. */
export const COUNTED_BODY_CHUNK = 16 * 1024;

/**
 * Where an `"endless"` {@link countedBody} fails its read: four times the bound of a `/models` listing (8 MiB), the
 * largest bound of a body that a probe reads. A reader that obeys its bound stops far before, and a reader with no bound
 * gets a fault, not all of the memory of the machine. Thus a regression fails its assertion, and does not stop the test
 * process.
 */
const ENDLESS_BODY_CAP = 32 * 1024 * 1024;

/**
 * A response body for a test of a bounded read: each item of `parts` as its own chunk, then chunks of `x` until the body
 * holds `size` bytes. An `"endless"` body has no end before {@link ENDLESS_BODY_CAP}. `pulled` gives the bytes that the
 * stream gave its reader. `cancelled` settles with the reason of the cancel when the reader cancels the stream, and
 * `wasCancelled` tells at once if it did. With `cancelFault`, the cancel fails with it, as a socket that is already gone
 * can.
 */
export function countedBody(
    parts: readonly (string | Uint8Array)[],
    size: number | "endless",
    cancelFault?: Error,
): { stream: ReadableStream<Uint8Array>; pulled: () => number; cancelled: Promise<unknown>; wasCancelled: () => boolean } {
    const queue = parts.map((part) => (typeof part === "string" ? new TextEncoder().encode(part) : part));
    const limit = size === "endless" ? ENDLESS_BODY_CAP : size;
    const filler = new Uint8Array(COUNTED_BODY_CHUNK).fill("x".charCodeAt(0));
    const { promise, resolve } = Promise.withResolvers<unknown>();
    let pulled = 0;
    let wasCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            const chunk = queue.shift() ?? filler.slice(0, Math.max(0, Math.min(COUNTED_BODY_CHUNK, limit - pulled)));
            if (chunk.byteLength > 0) {
                pulled += chunk.byteLength;
                controller.enqueue(chunk);
            } else if (size === "endless") controller.error(new Error(`the body passed the cap of ${String(ENDLESS_BODY_CAP)} bytes of the test`));
            else controller.close();
        },
        cancel(reason: unknown) {
            wasCancelled = true;
            resolve(reason);
            return cancelFault === undefined ? Promise.resolve() : Promise.reject(cancelFault);
        },
    });
    return { stream, pulled: () => pulled, cancelled: promise, wasCancelled: () => wasCancelled };
}

/** A response body that gives `head`, then fails its read with `fault`. */
export function faultyBody(head: string, fault: Error): ReadableStream<Uint8Array> {
    let given = false;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (given) {
                controller.error(fault);
                return;
            }
            given = true;
            controller.enqueue(new TextEncoder().encode(head));
        },
    });
}
