import { describe, expect, test } from "bun:test";

import { readBodyUpTo } from "../read-body.js";

/** A body with no end. It counts the chunks that the reader took, and whether the reader ended it. */
function endlessBody(chunkBytes: number) {
    const seen = { chunks: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            seen.chunks += 1;
            controller.enqueue(new Uint8Array(chunkBytes).fill(97));
        },
        cancel() {
            seen.cancelled = true;
        },
    });
    return { response: new Response(body), seen };
}

describe("readBodyUpTo", () => {
    test("gives a body of exactly the limit whole", async () => {
        expect(await readBodyUpTo(new Response("abcd"), 4)).toEqual({ text: "abcd", whole: true });
    });

    test("gives no text for an answer with no body", async () => {
        expect(await readBodyUpTo(new Response(null, { status: 204 }), 4)).toEqual({ text: "", whole: true });
    });

    test("stops a body with no end at the limit, and ends it", async () => {
        const { response, seen } = endlessBody(1_000);

        expect(await readBodyUpTo(response, 2_500)).toEqual({ text: "a".repeat(2_500), whole: false });
        expect(seen.chunks).toBeLessThan(6);
        expect(seen.cancelled).toBe(true);
    });
});
