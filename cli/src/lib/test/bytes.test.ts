import { describe, expect, test } from "bun:test";

import { COUNTED_BODY_CHUNK, countedBody, faultyBody } from "../../test_support/stream.ts";
import { formatIecBytes, readPrefix, type StreamPrefix } from "../bytes.ts";

describe("formatIecBytes", () => {
    test("gives whole bytes below 1024", () => {
        expect(formatIecBytes(0)).toBe("0 B");
        expect(formatIecBytes(1023)).toBe("1023 B");
    });

    test("gives KiB with one decimal from 1024", () => {
        expect(formatIecBytes(1024)).toBe("1.0 KiB");
        expect(formatIecBytes(1536)).toBe("1.5 KiB");
    });

    test("gives a value in each larger unit", () => {
        expect(formatIecBytes(1024 ** 2)).toBe("1.0 MiB");
        expect(formatIecBytes(5 * 1024 ** 3)).toBe("5.0 GiB");
        expect(formatIecBytes(2.5 * 1024 ** 4)).toBe("2.5 TiB");
    });

    test("moves to the next unit at the 1024 boundary of the lower one", () => {
        expect(formatIecBytes(1024 ** 2 - 1)).toBe("1024.0 KiB");
        expect(formatIecBytes(1024 ** 2)).toBe("1.0 MiB");
    });

    test("stays in TiB above the top unit", () => {
        expect(formatIecBytes(2048 * 1024 ** 4)).toBe("2048.0 TiB");
    });
});

// A cancel that fails, and a body with no end over a real socket, are in setup.test.ts: "the bound of an endpoint body that a probe reads".
describe("readPrefix", () => {
    /** The cause of a read that ended at a fault, else `undefined`. */
    function causeOf(out: StreamPrefix): unknown {
        return out.end === "fault" ? out.cause : undefined;
    }

    /**
     * A body that gives `head`, then nothing until its reader cancels it. With no queue (`highWaterMark` 0) the stream
     * pulls only for a read that waits, thus `waiting` settles when the read after `head` waits.
     */
    function stalledBody(head: string): { stream: ReadableStream<Uint8Array>; waiting: Promise<undefined>; cancelled: Promise<unknown> } {
        const waiting = Promise.withResolvers<undefined>();
        const cancelled = Promise.withResolvers<unknown>();
        let given = false;
        const stream = new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    if (!given) {
                        given = true;
                        controller.enqueue(new TextEncoder().encode(head));
                        return undefined;
                    }
                    waiting.resolve(undefined);
                    return new Promise<void>(() => {});
                },
                cancel(reason: unknown) {
                    cancelled.resolve(reason);
                },
            },
            { highWaterMark: 0 },
        );
        return { stream, waiting: waiting.promise, cancelled: cancelled.promise };
    }

    test("no stream gives no text, and the end is the whole stream", async () => {
        expect(await readPrefix(null, 8)).toEqual({ text: "", end: "whole" });
    });

    test.each([
        ["an empty stream", [], ""],
        ["a stream under the bound", ["abc"], "abc"],
        ["a stream of exactly the bound, in two chunks", ["abcd", "efgh"], "abcdefgh"],
    ])("%s gives each byte, and the end is the whole stream", async (_name, parts, text) => {
        const body = countedBody(parts, 0);

        expect(await readPrefix(body.stream, 8)).toEqual({ text, end: "whole" });
    });

    test("a stream of one byte past the bound gives the bytes of the bound, the end is the bound, and the read cancels the rest", async () => {
        // A stream that ends at once is closed before the cancel, and a closed stream gets no cancel. Thus the stream has no end.
        const body = countedBody(["abcd", "efghi"], "endless");

        expect(await readPrefix(body.stream, 8)).toEqual({ text: "abcdefgh", end: "bound" });
        await body.cancelled;
    });

    /** The bound of the rows that keep fewer bytes: four chunks, thus a read that stops at the kept bytes leaves chunks unpulled. */
    const KEEP_ROWS_BOUND = 4 * COUNTED_BODY_CHUNK;

    // A read that cancels at the kept bytes, and not at the bound, stops after the chunk of 9 bytes. Its end is then the
    // bound, the stream gets a cancel, and the chunks after it stay unpulled, thus each assertion of the row fails.
    test.each([
        ["past the kept bytes and under the bound", 3 * COUNTED_BODY_CHUNK],
        ["of exactly the bound", KEEP_ROWS_BOUND],
    ])(
        "with kept bytes below the bound, a stream %s gives the kept bytes, the end is the whole stream, the read pulls each byte, and nothing cancels the stream",
        async (_name, size) => {
            const body = countedBody(["abcd", "efghi"], size);

            expect(await readPrefix(body.stream, KEEP_ROWS_BOUND, { keepBytes: 8 })).toEqual({ text: "abcdefgh", end: "whole" });
            expect(body.pulled()).toBe(size);
            expect(body.wasCancelled()).toBe(false);
        },
    );

    test("with kept bytes below the bound, a stream of one byte past the bound gives the kept bytes, the end is the bound, and the read cancels the rest", async () => {
        const body = countedBody(["abcd", "efghi"], "endless");

        expect(await readPrefix(body.stream, 8, { keepBytes: 4 })).toEqual({ text: "abcd", end: "bound" });
        expect(body.wasCancelled()).toBe(true);
    });

    test("kept bytes past the bound keep only the bytes of the bound", async () => {
        const body = countedBody(["abcd", "efghi"], "endless");

        expect(await readPrefix(body.stream, 8, { keepBytes: 64 })).toEqual({ text: "abcdefgh", end: "bound" });
    });

    test("a read that fails before the bound gives the bytes before the fault, the end is the fault, and the cause is the error of the read", async () => {
        const fault = new Error("connection reset");

        const out = await readPrefix(faultyBody("upstream reset", fault), 64);

        expect(out).toEqual({ text: "upstream reset", end: "fault", cause: fault });
        expect(causeOf(out)).toBe(fault);
    });

    test("a read that fails past the kept bytes, under the bound, gives the kept bytes, the end is the fault, and the cause is the error of the read", async () => {
        const fault = new Error("connection reset");

        const out = await readPrefix(faultyBody("abcdefghij", fault), 64, { keepBytes: 8 });

        expect(out).toEqual({ text: "abcdefgh", end: "fault", cause: fault });
        expect(causeOf(out)).toBe(fault);
    });

    test("an abort of the signal while a read waits cancels the stream with the reason, gives the bytes before it, the end is the fault, and the cause is the reason", async () => {
        const body = stalledBody("abc");
        const reads = new AbortController();
        const reason = new Error("the call ended");
        const read = readPrefix(body.stream, 64, { signal: reads.signal });
        await body.waiting;

        reads.abort(reason);

        const out = await read;
        expect(out).toEqual({ text: "abc", end: "fault", cause: reason });
        expect(causeOf(out)).toBe(reason);
        expect(await body.cancelled).toBe(reason);
    });

    test("a signal aborted before the call cancels the stream with the reason, the read gives no bytes, the end is the fault, and the cause is the reason", async () => {
        const body = countedBody(["abc"], "endless");
        const reason = new Error("the call ended");

        const out = await readPrefix(body.stream, 64, { signal: AbortSignal.abort(reason) });

        expect(out).toEqual({ text: "", end: "fault", cause: reason });
        expect(causeOf(out)).toBe(reason);
        expect(body.wasCancelled()).toBe(true);
        expect(await body.cancelled).toBe(reason);
    });

    test("a character whose bytes are in two chunks is whole in the text", async () => {
        const umlaut = new TextEncoder().encode("ü");
        const body = countedBody(["at ", umlaut.subarray(0, 1), umlaut.subarray(1), "ber"], 0);

        expect(await readPrefix(body.stream, 64)).toEqual({ text: "at über", end: "whole" });
    });
});
