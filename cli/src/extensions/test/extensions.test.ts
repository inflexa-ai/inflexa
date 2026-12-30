import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { z } from "zod";

// Side-effect import: installs JSON.parseWith / Response.jsonWith / Date.relativeAge / Promise.sleep /
// Number.prototype.formatBytes,
// via the same central loader the app uses — so this also catches a loader that forgot an ext file.
import "../index.ts";

describe("JSON.parseWith", () => {
    const schema = z.object({ a: z.number() });

    test("returns the parsed value when the JSON is valid and matches the schema", () => {
        expect(JSON.parseWith('{"a":1}', schema)).toEqual({ a: 1 });
    });

    test("returns null on malformed JSON", () => {
        expect(JSON.parseWith("{not json", schema)).toBeNull();
    });

    test("returns null when valid JSON fails the schema", () => {
        expect(JSON.parseWith('{"a":"not-a-number"}', schema)).toBeNull();
    });

    test("returns null when a refine of the schema throws", () => {
        const throwing = z.number().refine(() => {
            throw new Error("refine defect");
        });
        expect(JSON.parseWith("1", throwing)).toBeNull();
    });
});

describe("JSON.parseResult", () => {
    const schema = z.object({ a: z.number() });

    test("gives the parsed value when the JSON is valid and matches the schema", () => {
        expect(JSON.parseResult('{"a":1}', schema)._unsafeUnwrap()).toEqual({ a: 1 });
    });

    test("gives a malformed error with the cause of the parse on malformed JSON", () => {
        const error = JSON.parseResult("{not json", schema)._unsafeUnwrapErr();
        expect(error.type).toBe("malformed");
        if (error.type !== "malformed") throw new Error("expected a malformed error");
        expect(error.cause).toBeInstanceOf(SyntaxError);
    });

    test("gives a mismatch error with the zod error when valid JSON fails the schema", () => {
        const error = JSON.parseResult('{"a":"not-a-number"}', schema)._unsafeUnwrapErr();
        expect(error.type).toBe("mismatch");
        if (error.type !== "mismatch") throw new Error("expected a mismatch error");
        expect(error.error).toBeInstanceOf(z.ZodError);
        expect(error.error.issues[0]?.path).toEqual(["a"]);
    });

    test("lets a throw from a refine of the schema propagate", () => {
        const throwing = z.number().refine(() => {
            throw new Error("refine defect");
        });
        expect(() => JSON.parseResult("1", throwing)).toThrow("refine defect");
    });
});

describe("Response.prototype.jsonWith", () => {
    const schema = z.object({ a: z.number() });

    test("returns the parsed body when valid", async () => {
        expect(await new Response('{"a":1}').jsonWith(schema)).toEqual({ a: 1 });
    });

    test("returns null on a non-JSON body", async () => {
        expect(await new Response("not json").jsonWith(schema)).toBeNull();
    });

    test("returns null when the body fails the schema", async () => {
        expect(await new Response('{"a":"not-a-number"}').jsonWith(schema)).toBeNull();
    });

    test("returns null and stops reading when a response exceeds the byte limit", async () => {
        let pulls = 0;
        let cancelled = false;
        const padding = "x".repeat(64 * 1024);
        const large = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (pulls === 0) controller.enqueue(new TextEncoder().encode('{"a":1,"p":"'));
                pulls += 1;
                if (pulls <= 10) controller.enqueue(new TextEncoder().encode(padding));
                else {
                    controller.enqueue(new TextEncoder().encode('"}'));
                    controller.close();
                }
            },
            cancel() {
                cancelled = true;
            },
        });
        expect(await new Response(large).jsonWith(schema, 128 * 1024)).toBeNull();
        expect(cancelled).toBe(true);
        expect(pulls).toBeLessThanOrEqual(5);
    });
});

describe("Date.relativeAge", () => {
    // Pin the clock so bucket boundaries are exact rather than racing real time.
    const NOW = 1_700_000_000_000;

    test("below a minute renders a single seconds unit", () => {
        const now = spyOn(Date, "now").mockReturnValue(NOW);
        try {
            expect(Date.relativeAge(NOW)).toBe("0s");
            expect(Date.relativeAge(NOW - 5_000)).toBe("5s");
            expect(Date.relativeAge(NOW - 59_000)).toBe("59s"); // upper edge of the seconds range
        } finally {
            now.mockRestore();
        }
    });

    test("from a minute up renders the largest unit plus the next one down, zero-padded", () => {
        const now = spyOn(Date, "now").mockReturnValue(NOW);
        try {
            expect(Date.relativeAge(NOW - 60_000)).toBe("1m00s"); // the seconds→minutes boundary
            expect(Date.relativeAge(NOW - 305_000)).toBe("5m05s"); // second unit zero-pads to two digits
            expect(Date.relativeAge(NOW - 331_000)).toBe("5m31s");
            expect(Date.relativeAge(NOW - 3_599_000)).toBe("59m59s"); // upper edge of the minutes range
            expect(Date.relativeAge(NOW - 3_600_000)).toBe("1h00m"); // the minutes→hours boundary
            expect(Date.relativeAge(NOW - 32_040_000)).toBe("8h54m");
            expect(Date.relativeAge(NOW - 86_340_000)).toBe("23h59m"); // upper edge of the hours range
            expect(Date.relativeAge(NOW - 86_400_000)).toBe("1d00h"); // the hours→days boundary
            expect(Date.relativeAge(NOW - 187_200_000)).toBe("2d04h");
        } finally {
            now.mockRestore();
        }
    });

    test("clamps a future timestamp (clock skew) to 0s", () => {
        const now = spyOn(Date, "now").mockReturnValue(NOW);
        try {
            expect(Date.relativeAge(NOW + 10_000)).toBe("0s");
        } finally {
            now.mockRestore();
        }
    });

    test("a non-finite `since` renders 0s rather than a NaN string", () => {
        expect(Date.relativeAge(NaN)).toBe("0s");
        expect(Date.relativeAge(Infinity)).toBe("0s");
        expect(Date.relativeAge(-Infinity)).toBe("0s");
    });
});

describe("Date.formatDuration", () => {
    test("sub-second spans render whole milliseconds", () => {
        expect(Date.formatDuration(14)).toBe("14ms");
        expect(Date.formatDuration(0)).toBe("0ms");
        expect(Date.formatDuration(999)).toBe("999ms"); // upper edge of the ms range
    });

    test("under-a-minute spans render one decimal second", () => {
        expect(Date.formatDuration(1000)).toBe("1.0s"); // first value past the ms range
        expect(Date.formatDuration(1400)).toBe("1.4s");
        expect(Date.formatDuration(59_900)).toBe("59.9s");
        expect(Date.formatDuration(59_999)).toBe("60.0s"); // still the seconds branch (rounds up to 60.0)
    });

    test("a sub-second span that rounds up to 1000ms reads 1.0s, never 1000ms", () => {
        // The branch is decided on the rounded value, so 999.6ms crosses into the seconds range instead
        // of printing an out-of-range "1000ms".
        expect(Date.formatDuration(999.6)).toBe("1.0s");
        expect(Date.formatDuration(999.4)).toBe("999ms"); // rounds down → stays in the ms range
    });

    test("a minute or more renders minutes + zero-padded seconds, no spaces", () => {
        expect(Date.formatDuration(60_000)).toBe("1m00s"); // the seconds→minutes boundary
        expect(Date.formatDuration(125_000)).toBe("2m05s");
        expect(Date.formatDuration(4_330_000)).toBe("72m10s"); // large spans stay in minutes
    });

    test("clamps a negative duration to 0ms", () => {
        expect(Date.formatDuration(-5)).toBe("0ms");
    });

    test("a non-finite duration renders 0ms rather than a NaN string", () => {
        expect(Date.formatDuration(NaN)).toBe("0ms");
        expect(Date.formatDuration(Infinity)).toBe("0ms");
        expect(Date.formatDuration(-Infinity)).toBe("0ms");
    });
});

describe("Date.ago", () => {
    const NOW = 1_700_000_000_000;

    test("returns an ISO timestamp `ms` before now", () => {
        const now = spyOn(Date, "now").mockReturnValue(NOW);
        try {
            expect(Date.ago(0)).toBe(new Date(NOW).toISOString());
            expect(Date.ago(5 * 60_000)).toBe(new Date(NOW - 5 * 60_000).toISOString());
        } finally {
            now.mockRestore();
        }
    });

    test("round-trips through String.relativeAge to a stable bucket", () => {
        const now = spyOn(Date, "now").mockReturnValue(NOW);
        try {
            // `ago(5m)` is exactly five minutes back, so its age reads `5m00s`.
            expect(Date.ago(5 * 60_000).relativeAge()).toBe("5m00s");
        } finally {
            now.mockRestore();
        }
    });
});

describe("String.relativeAge", () => {
    const NOW = 1_700_000_000_000;

    test("parses a serialized date and renders the same buckets as Date.relativeAge", () => {
        const now = spyOn(Date, "now").mockReturnValue(NOW);
        try {
            expect(new Date(NOW - 5_000).toISOString().relativeAge()).toBe("5s");
            expect(new Date(NOW - 331_000).toISOString().relativeAge()).toBe("5m31s");
            expect(new Date(NOW - 32_040_000).toISOString().relativeAge()).toBe("8h54m");
        } finally {
            now.mockRestore();
        }
    });

    test("returns null for an unparseable string, leaving the fallback to the caller", () => {
        // Deliberately null, not an em dash: the extension is glyph-free so callers pick their own
        // fallback (the sidebar rail an em dash, the run block nothing).
        expect("not-a-timestamp".relativeAge()).toBeNull();
        expect("".relativeAge()).toBeNull();
    });
});

describe("Promise.sleep", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test("resolves at the requested delay and not before", async () => {
        let done = false;
        const sleeping = Promise.sleep(20).then(() => {
            done = true;
        });
        jest.advanceTimersByTime(19);
        await Promise.resolve();
        expect(done).toBe(false);
        jest.advanceTimersByTime(1);
        await sleeping;
        expect(done).toBe(true);
    });
});

describe("Number.prototype.formatBytes", () => {
    test("renders whole bytes below the first unit step", () => {
        expect((0).formatBytes()).toBe("0 B");
        expect((812).formatBytes()).toBe("812 B");
        expect((1023).formatBytes()).toBe("1023 B"); // upper edge of the bytes range
    });

    test("each unit steps at 1024 of the one below it", () => {
        expect((1024).formatBytes()).toBe("1.0 KB"); // the bytes→KB boundary
        expect((1_048_064).formatBytes()).toBe("1023.5 KB"); // upper edge of the KB range
        expect((1024 ** 2).formatBytes()).toBe("1.0 MB"); // the KB→MB boundary
        expect((37_748_736).formatBytes()).toBe("36.0 MB");
        expect((1024 ** 3).formatBytes()).toBe("1.0 GB"); // the MB→GB boundary
        expect((1_503_238_553).formatBytes()).toBe("1.4 GB");
    });

    test("GB is the top unit — a terabyte-scale count keeps counting in GB", () => {
        expect((1024 ** 4).formatBytes()).toBe("1024.0 GB");
    });

    test("a count that rounds up at the top of a range promotes instead of printing a unit that does not exist", () => {
        // Each of these is a hair under the next unit, so one-decimal rounding would carry it to
        // "1024" in its own unit — a reading no scale uses.
        expect((1023.6).formatBytes()).toBe("1.0 KB");
        expect((1024 ** 2 - 1).formatBytes()).toBe("1.0 MB");
        expect((1024 ** 3 - 1).formatBytes()).toBe("1.0 GB");
    });

    test("clamps a negative count to 0 B", () => {
        expect((-5).formatBytes()).toBe("0 B");
    });

    test("a non-finite count renders 0 B rather than a NaN string", () => {
        expect(NaN.formatBytes()).toBe("0 B");
        expect(Infinity.formatBytes()).toBe("0 B");
        expect((-Infinity).formatBytes()).toBe("0 B");
    });
});

describe("Number.prototype.formatTokens", () => {
    test("renders whole tokens below the first unit step", () => {
        expect((0).formatTokens()).toBe("0");
        expect((812).formatTokens()).toBe("812");
        expect((999).formatTokens()).toBe("999"); // upper edge of the whole-token range
    });

    test("each unit steps at 1000 of the one below it — a decimal basis, unlike formatBytes", () => {
        expect((1000).formatTokens()).toBe("1.0k"); // the tokens→k boundary
        expect((12_400).formatTokens()).toBe("12.4k");
        expect((999_900).formatTokens()).toBe("999.9k"); // upper edge of the k range
        expect((1_000_000).formatTokens()).toBe("1.0M"); // the k→M boundary
        expect((3_200_000).formatTokens()).toBe("3.2M");
    });

    test("M is the top unit — a billions-scale count keeps counting in M rather than colliding with the byte unit", () => {
        expect((1_000_000_000).formatTokens()).toBe("1000.0M");
    });

    test("a count that rounds up at the top of a range promotes instead of printing a unit that does not exist", () => {
        expect((999.6).formatTokens()).toBe("1.0k");
        expect((999_960).formatTokens()).toBe("1.0M");
    });

    test("clamps a negative count to 0", () => {
        expect((-5).formatTokens()).toBe("0");
    });

    test("a non-finite count renders 0 rather than a NaN string", () => {
        expect(NaN.formatTokens()).toBe("0");
        expect(Infinity.formatTokens()).toBe("0");
        expect((-Infinity).formatTokens()).toBe("0");
    });
});
