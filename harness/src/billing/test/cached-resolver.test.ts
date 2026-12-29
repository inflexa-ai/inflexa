/** The age of an answer of the cached resolver, which counts from its question. */

import { afterEach, beforeEach, expect, it, setSystemTime } from "bun:test";
import { ResultAsync } from "neverthrow";

import { createCachedResolver } from "../cached-resolver.js";

const TTL_MS = 10_000;
const START = Date.UTC(2026, 0, 1);
const at = (ms: number): void => void setSystemTime(new Date(START + ms));

/** The answers that the fetches wait for, in the order of the questions. */
let replies: ((value: string) => void)[];
let ask: () => ResultAsync<string, never>;

beforeEach(() => {
    at(0);
    replies = [];
    const resolver = createCachedResolver<string, string, never>({
        ttlMs: TTL_MS,
        maxEntries: 4,
        keyFn: (key) => key,
        fetch: () => ResultAsync.fromSafePromise(new Promise<string>((resolve) => replies.push(resolve))),
    });
    ask = () => resolver("drive");
});

afterEach(() => {
    setSystemTime();
});

it("asks again after the time to live of a question whose reply came late", async () => {
    const slow = ask();
    at(9_000);
    replies[0]?.("open");
    expect((await slow)._unsafeUnwrap()).toBe("open");
    at(TTL_MS);

    const next = ask();
    replies[1]?.("protected");

    expect((await next)._unsafeUnwrap()).toBe("protected");
});

it("does not join a question that is older than the time to live, and its late reply replaces no newer one", async () => {
    const slow = ask();
    at(TTL_MS);
    const next = ask();
    expect(replies).toHaveLength(2);
    replies[1]?.("protected");
    expect((await next)._unsafeUnwrap()).toBe("protected");

    replies[0]?.("open");
    expect((await slow)._unsafeUnwrap()).toBe("open");

    expect((await ask())._unsafeUnwrap()).toBe("protected");
    expect(replies).toHaveLength(2);
});

it("shares one question between the callers of its time to live", async () => {
    const first = ask();
    const second = ask();
    replies[0]?.("open");

    expect([(await first)._unsafeUnwrap(), (await second)._unsafeUnwrap()]).toEqual(["open", "open"]);
    expect((await ask())._unsafeUnwrap()).toBe("open");
    expect(replies).toHaveLength(1);
});
