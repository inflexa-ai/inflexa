import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it } from "bun:test";
import { z } from "zod";

/** A `fetch` test double: the callable plus the `preconnect` member that `typeof fetch` carries. */
function fetchDouble(run: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
    return Object.assign(run, { preconnect: fetch.preconnect });
}

import { createRateLimitSchedule } from "../../../lib/rate-limit.js";
import { requestJson } from "../http.js";

const BodySchema = z.object({ ok: z.boolean() });

describe("shared source HTTP request policy", () => {
    it("charges the timeout to the network call, not to time spent queueing", async () => {
        // Real time, one request at a time, paced 40ms apart: the last of four
        // is admitted around 120ms — well past a 60ms timeout that a caller
        // armed before queueing. Each attempt must be timed from its own start.
        const options = {
            schedule: createRateLimitSchedule({ maxConcurrency: 1, requestsPerSecond: 25, maxRetries: 0, maxRetryDelayMs: 0 }),
            timeoutMs: 60,
            fetch: fetchDouble((_url, init) => {
                // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the abort reason rides as-is; the awaiter classifies the abort by its name.
                if (init?.signal?.aborted) return Promise.reject(init.signal.reason);
                return Promise.resolve(Response.json({ ok: true }));
            }),
        };

        const results = await Promise.all(Array.from({ length: 4 }, () => requestJson("https://example.test", BodySchema, options)));

        expect(results.map((result) => result.status)).toEqual(["ok", "ok", "ok", "ok"]);
    });

    it("reports a slow network call as a timeout", async () => {
        const result = await requestJson("https://example.test", BodySchema, {
            timeoutMs: 5,
            fetch: fetchDouble(
                (_url, init) =>
                    new Promise((_resolve, reject) => {
                        const signal = init?.signal;
                        signal?.addEventListener("abort", () => {
                            // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the abort reason rides as-is; the awaiter classifies the abort by its name.
                            reject(signal.reason);
                        });
                    }),
            ),
        });

        expect(result).toMatchObject({ status: "unavailable", detail: "request timed out after 5ms" });
    });

    it("honors Retry-After within the configured delay bound", async () => {
        let calls = 0;
        const waits: number[] = [];
        const result = await requestJson("https://example.test", BodySchema, {
            maxRetries: 2,
            maxRetryDelayMs: 1_000,
            sleep: (milliseconds: number): Promise<void> => {
                waits.push(milliseconds);

                return Promise.resolve();
            },
            fetch: fetchDouble(() => {
                calls += 1;
                return Promise.resolve(calls === 1 ? new Response("later", { status: 429, headers: { "retry-after": "2" } }) : Response.json({ ok: true }));
            }),
        });

        expect(result).toMatchObject({ status: "ok" });
        expect(calls).toBe(2);
        expect(waits).toEqual([1_000]);
    });

    it("stops retrying after the configured retry count", async () => {
        let calls = 0;
        const result = await requestJson("https://example.test", BodySchema, {
            maxRetries: 2,
            maxRetryDelayMs: 10,
            sleep: async (): Promise<void> => {},
            fetch: fetchDouble(() => {
                calls += 1;
                return Promise.resolve(new Response("unavailable", { status: 503 }));
            }),
        });

        expect(result).toMatchObject({ status: "unavailable", detail: "HTTP 503" });
        expect(calls).toBe(3);
    });

    it("re-enters the admission gate on every retry", async () => {
        let admitted = 0;
        let calls = 0;
        const result = await requestJson("https://example.test", BodySchema, {
            maxRetries: 1,
            maxRetryDelayMs: 0,
            sleep: async (): Promise<void> => {},
            schedule: async <T>(operation: () => Promise<T>): Promise<T> => {
                admitted += 1;
                return await operation();
            },
            fetch: fetchDouble(() => {
                calls += 1;
                return Promise.resolve(calls === 1 ? new Response("later", { status: 429 }) : Response.json({ ok: true }));
            }),
        });

        expect(result).toMatchObject({ status: "ok" });
        expect(admitted).toBe(2);
    });

    it("holds its place in the queue until the body has arrived", async () => {
        let open = 0;
        let most = 0;
        const options = {
            schedule: createRateLimitSchedule({ maxConcurrency: 1, requestsPerSecond: 1_000, maxRetries: 0, maxRetryDelayMs: 0 }),
            fetch: fetchDouble(() => {
                open += 1;
                most = Math.max(most, open);
                const body = new ReadableStream<Uint8Array>({
                    async pull(controller) {
                        await sleep(5);
                        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
                        open -= 1;
                        controller.close();
                    },
                });
                return Promise.resolve(new Response(body));
            }),
        };

        const results = await Promise.all(Array.from({ length: 3 }, () => requestJson("https://example.test", BodySchema, options)));

        expect(results.map(({ status }) => status)).toEqual(["ok", "ok", "ok"]);
        expect(most).toBe(1);
    });
});
