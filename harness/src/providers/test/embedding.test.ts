import { describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";

import { createEmbeddingProvider } from "../embedding.js";
import type { ReadScope, ResolvableSession } from "../../auth/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { Logger } from "../../lib/logger.js";
import { makeSession } from "../__fixtures__/session.js";
import type { ResolveRequestHeaders } from "../request-headers.js";
import type { EmbeddingProvider, FetchLike } from "../types.js";

const hostHeaders: Record<string, string> = {
    "X-Attribution-Context": "ctx-emb",
    "X-Attribution-Key": "key-emb",
};

type FakeEmbedding = {
    object: "embedding";
    index: number;
    embedding: number[];
};

/** A `fetch` that records request headers and replays a canned embedding response. */
function fakeEmbeddingFetch(data: FakeEmbedding[]): {
    fetch: FetchLike;
    lastHeaders: () => Headers;
} {
    let captured: Headers | undefined;
    const fetchImpl: FetchLike = (_input, init) => {
        captured = new Headers(init?.headers);
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    object: "list",
                    model: "text-embedding-3-small",
                    data,
                    usage: { prompt_tokens: 6, total_tokens: 6 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            ),
        );
    };
    return {
        fetch: fetchImpl,
        lastHeaders: () => {
            if (!captured) throw new Error("fetch was never called");
            return captured;
        },
    };
}

describe("createEmbeddingProvider.embed", () => {
    /** The provider over one fake embedding wire: the billing URL, the test token, and the host headers. */
    function providerOver(fake: ReturnType<typeof fakeEmbeddingFetch>): ReturnType<typeof createEmbeddingProvider> {
        return createEmbeddingProvider({
            baseURL: "http://billing.test/openai",
            token: "test-token",
            dimensions: 3,
            resolveRequestHeaders: () => okAsync(hostHeaders),
            fetch: fake.fetch,
        });
    }
    it("maps a fake embedding response to number[][]", async () => {
        const fake = fakeEmbeddingFetch([
            { object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] },
            { object: "embedding", index: 1, embedding: [0.4, 0.5, 0.6] },
        ]);
        const provider = providerOver(fake);

        const result = (await provider.embed(["alpha", "beta"], makeSession()))._unsafeUnwrap();

        expect(result).toEqual([
            [0.1, 0.2, 0.3],
            [0.4, 0.5, 0.6],
        ]);
    });

    it("gives the hook the project of a search with no analysis, and names it in a failure", async () => {
        const scopes: ReadScope[] = [];
        const session: ResolvableSession = { ...makeSession(), scope: { kind: "project", projectId: "P" } };
        const fake = fakeEmbeddingFetch([{ object: "embedding", index: 0, embedding: [0.1] }]);
        const over = (hook: ResolveRequestHeaders) =>
            createEmbeddingProvider({ baseURL: "http://billing.test/openai", token: "t", dimensions: 1, resolveRequestHeaders: hook, fetch: fake.fetch });

        const embedded = await over(({ scope }) => {
            scopes.push(scope);
            return okAsync(hostHeaders);
        }).embed(["alpha"], session);
        const refused = await over(() => errAsync({ reason: "no funds", suspend: true })).embed(["alpha"], session);

        expect(embedded._unsafeUnwrap()).toEqual([[0.1]]);
        expect(scopes).toEqual([{ kind: "project", projectId: "P" }]);
        expect(fake.lastHeaders().get("X-Attribution-Context")).toBe("ctx-emb");
        expect(refused._unsafeUnwrapErr().type).toBe("suspend");
        expect(refused._unsafeUnwrapErr().message).toContain("project:P");
    });

    it("gives the lowest similarity that the host names, and none for a model with no measurement", () => {
        const deps = { baseURL: "http://billing.test/openai", token: "t" };
        const custom = { ...deps, model: "m", dimensions: 8 };

        expect(createEmbeddingProvider({ ...custom, minSimilarity: 0.4 })).toMatchObject({ dimensions: 8, minSimilarity: 0.4 });
        expect(createEmbeddingProvider(custom).minSimilarity).toBeUndefined();
        expect(createEmbeddingProvider(deps).minSimilarity).toBe(0.3);
        expect(createEmbeddingProvider({ ...deps, model: "text-embedding-3-small" }).minSimilarity).toBe(0.3);
    });

    it("re-keys out-of-order response data by index", async () => {
        const fake = fakeEmbeddingFetch([
            { object: "embedding", index: 1, embedding: [0.4, 0.5, 0.6] },
            { object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] },
        ]);
        const provider = providerOver(fake);

        const result = (await provider.embed(["alpha", "beta"], makeSession()))._unsafeUnwrap();

        expect(result).toEqual([
            [0.1, 0.2, 0.3],
            [0.4, 0.5, 0.6],
        ]);
    });

    it("short-circuits on empty input without a wire call", async () => {
        const fake = fakeEmbeddingFetch([]);
        const provider = providerOver(fake);

        expect((await provider.embed([], makeSession()))._unsafeUnwrap()).toEqual([]);
        expect(() => fake.lastHeaders()).toThrow("fetch was never called");
    });

    it("adds the headers of the hook to the request as the hook gives them", async () => {
        const fake = fakeEmbeddingFetch([{ object: "embedding", index: 0, embedding: [0.1] }]);
        const provider = createEmbeddingProvider({
            baseURL: "http://gateway.test/openai",
            token: "test-token",
            dimensions: 1,
            resolveRequestHeaders: () => okAsync(hostHeaders),
            fetch: fake.fetch,
        });

        (await provider.embed(["alpha"], makeSession()))._unsafeUnwrap();

        expect(fake.lastHeaders().get("x-attribution-context")).toBe("ctx-emb");
        expect(fake.lastHeaders().get("x-attribution-key")).toBe("key-emb");
    });

    it("sends no request when the hook refuses, and gives the refusal as a provider error", async () => {
        const fake = fakeEmbeddingFetch([{ object: "embedding", index: 0, embedding: [0.1] }]);
        const refusing = (suspend: boolean) =>
            createEmbeddingProvider({
                baseURL: "http://gateway.test/openai",
                token: "test-token",
                resolveRequestHeaders: () => errAsync({ reason: "no_funds", suspend }),
                fetch: fake.fetch,
            });

        expect((await refusing(false).embed(["alpha"], makeSession()))._unsafeUnwrapErr()).toMatchObject({ type: "provider", retryable: false });
        expect((await refusing(true).embed(["alpha"], makeSession()))._unsafeUnwrapErr()).toMatchObject({
            type: "suspend",
            reason: "no_funds",
            retryable: false,
        });
        expect(() => fake.lastHeaders()).toThrow("fetch was never called");
    });

    it("calls the hook before each attempt", async () => {
        let fetches = 0;
        let hookCalls = 0;
        const sent: string[] = [];
        const served = fakeEmbeddingFetch([{ object: "embedding", index: 0, embedding: [0.1] }]);
        const provider = createEmbeddingProvider({
            baseURL: "http://gateway.test/openai",
            token: "test-token",
            dimensions: 1,
            resolveRequestHeaders: () => {
                hookCalls += 1;
                return okAsync({ "x-attempt": `attempt-${hookCalls}` });
            },
            fetch: async (input, init) => {
                fetches += 1;
                sent.push(new Headers(init?.headers).get("x-attempt") ?? "");
                if (fetches === 1) return new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503 });
                return served.fetch(input, init);
            },
        });

        expect((await provider.embed(["alpha"], makeSession()))._unsafeUnwrap()).toEqual([[0.1]]);
        expect(hookCalls).toBe(2);
        expect(sent).toEqual(["attempt-1", "attempt-2"]);
    }, 10_000);

    it("never retries a status that the map of the host holds", async () => {
        let fetches = 0;
        const provider = createEmbeddingProvider({
            baseURL: "http://gateway.test/openai",
            token: "test-token",
            suspendOn: { 429: "quota_exhausted" },
            fetch: () => {
                fetches += 1;
                return Promise.resolve(new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 }));
            },
        });

        expect((await provider.embed(["alpha"], makeSession()))._unsafeUnwrapErr()).toMatchObject({ type: "suspend", reason: "quota_exhausted" });
        expect(fetches).toBe(1);
    });

    /** A provider of vectors of one number over a real server, with the count of its requests. */
    function overServer(answer: (request: Request) => Response | Promise<Response>): {
        provider: EmbeddingProvider;
        url: string;
        requests: () => number;
        stop: () => Promise<void>;
    } {
        let requests = 0;
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: (request) => {
                requests += 1;
                return answer(request);
            },
        });
        const url = new URL("/v1", server.url).href;
        const provider = createEmbeddingProvider({ baseURL: url, token: "test-token", dimensions: 1 });
        return { provider, url, requests: () => requests, stop: () => server.stop(true) };
    }
    const answerOf = (...vectors: unknown[]): Response =>
        Response.json({ object: "list", model: "m", data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })) });

    it("sends the text to its endpoint only: a redirect is a failure (scenario: The endpoint redirects)", async () => {
        const target = overServer(() => answerOf([0.1]));
        const first = overServer(() => answerOf([0.1]));
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(target.stop);
        cleanup.defer(first.stop);
        expect((await first.provider.embed(["alpha"], makeSession()))._unsafeUnwrap()).toEqual([[0.1]]);
        for (const status of [301, 302, 303, 307, 308]) {
            const redirecting = overServer(() => new Response("connection reset", { status, headers: { location: `${target.url}/embeddings` } }));
            cleanup.defer(redirecting.stop);
            const error = (await redirecting.provider.embed(["alpha"], makeSession()))._unsafeUnwrapErr();
            expect(error).toMatchObject({ type: "provider", retryable: false });
            expect(error.message).toContain(`HTTP ${status}`);
            expect(redirecting.requests()).toBe(1);
        }
        expect(target.requests()).toBe(0);
    });

    it("a redirect whose body cannot be canceled is still no retry", async () => {
        let requests = 0;
        const provider = createEmbeddingProvider({
            baseURL: "http://gateway.test/openai",
            token: "test-token",
            fetch: () => {
                requests += 1;
                const body = new ReadableStream({ cancel: () => Promise.reject(new Error("connection reset")) });
                return Promise.resolve(new Response(body, { status: 302 }));
            },
        });
        const error = (await provider.embed(["alpha"], makeSession()))._unsafeUnwrapErr();
        expect(error).toMatchObject({ type: "provider", retryable: false });
        expect(error.message).toContain("HTTP 302");
        expect(requests).toBe(1);
    });

    it("stops the read of an answer over 32 MiB, and does not ask again (scenario: An answer that is too large)", async () => {
        let sent = 0;
        const chunk = new Uint8Array(1024 * 1024).fill(32);
        const endless = overServer(
            () =>
                new Response(
                    new ReadableStream({
                        pull: (controller) => {
                            sent += 1;
                            controller.enqueue(chunk);
                            if (sent === 200) controller.close();
                        },
                    }),
                    { headers: { "content-type": "application/json" } },
                ),
        );
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(endless.stop);

        const error = (await endless.provider.embed(["alpha"], makeSession()))._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "provider", retryable: false });
        expect(error.message).toContain("larger than 33554432 bytes");
        expect(sent).toBeLessThan(200);
        expect(endless.requests()).toBe(1);
    });

    it("limits the bytes after the decompression, and an answer at the limit passes", async () => {
        const limit = 32 * 1024 * 1024;
        const paddedTo = (bytes: number): Response => {
            const json = JSON.stringify({ object: "list", model: "m", data: [{ object: "embedding", index: 0, embedding: [0.1] }] });
            return new Response(Bun.gzipSync(Buffer.from(json.padEnd(bytes))), { headers: { "content-type": "application/json", "content-encoding": "gzip" } });
        };
        await using cleanup = new AsyncDisposableStack();
        const atLimit = overServer(() => paddedTo(limit));
        cleanup.defer(atLimit.stop);
        const over = overServer(() => paddedTo(limit + 1));
        cleanup.defer(over.stop);

        expect((await atLimit.provider.embed(["alpha"], makeSession()))._unsafeUnwrap()).toEqual([[0.1]]);
        expect((await over.provider.embed(["alpha"], makeSession()))._unsafeUnwrapErr().message).toContain("larger than 33554432 bytes");
        expect(over.requests()).toBe(1);
    });

    it.each([401, 402, 429, 500])("a too large answer with the status %p is no retry, no credential error, and no pause", async (status) => {
        const large = overServer(() => new Response(new Uint8Array(33 * 1024 * 1024), { status }));
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(large.stop);

        const error = (await large.provider.embed(["alpha"], makeSession()))._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "provider", retryable: false });
        expect(error.message).toContain("larger than 33554432 bytes");
        expect(large.requests()).toBe(1);
    });

    it("an abort during the wait for a retry sends no other request, also when its reason is a timeout", async () => {
        const failing = overServer(() => new Response(null, { status: 503 }));
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(failing.stop);
        const controller = new AbortController();
        // The envelope logs each retry just before its wait, whose length is random.
        const logger: Logger = { ...createNoopLogger(), debug: () => controller.abort(new DOMException("late", "TimeoutError")) };
        const provider = createEmbeddingProvider({ baseURL: failing.url, token: "test-token", dimensions: 1, logger });

        const error = (await provider.embed(["alpha"], makeSession(), controller.signal))._unsafeUnwrapErr();

        expect(controller.signal.aborted).toBe(true);
        expect(error).toMatchObject({ type: "provider", retryable: false });
        expect(error.message).toContain("the caller stopped the embedding");
        expect(failing.requests()).toBe(1);
    });

    it("an aborted signal does not call the headers hook", async () => {
        let hookCalls = 0;
        const provider = createEmbeddingProvider({
            baseURL: "http://gateway.test/openai",
            token: "test-token",
            resolveRequestHeaders: () => {
                hookCalls += 1;
                return okAsync(hostHeaders);
            },
        });
        expect((await provider.embed(["alpha"], makeSession(), AbortSignal.abort()))._unsafeUnwrapErr()).toMatchObject({ type: "provider", retryable: false });
        expect(hookCalls).toBe(0);
    });

    it("refuses an answer whose indexes do not name each text one time", async () => {
        const rowsOf = (...indexes: unknown[]): Response =>
            Response.json({ object: "list", data: indexes.map((index) => ({ object: "embedding", index, embedding: [0.1] })) });
        for (const indexes of [
            [0, 0],
            [0, 2],
            [-1, 0],
            [0, 0.5],
            [0, null],
            [0, "1"],
        ]) {
            const server = overServer(() => rowsOf(...indexes));
            const error = (await server.provider.embed(["alpha", "beta"], makeSession()))._unsafeUnwrapErr();
            await server.stop();
            expect([indexes, error.type, error.retryable, "vectorWidth" in error]).toEqual([indexes, "provider", false, false]);
        }
    });

    it("names a width only when all vectors have it", async () => {
        for (const answer of [
            [[0.1, 0.2], [0.1]],
            [
                [0.1, 0.2],
                [0.1, 0.2, 0.3],
            ],
            [[0.1, 0.2], null],
        ]) {
            const server = overServer(() => answerOf(...answer));
            const error = (await server.provider.embed(["alpha", "beta"], makeSession()))._unsafeUnwrapErr();
            await server.stop();
            expect([error.type, error.retryable, "vectorWidth" in error]).toEqual(["provider", false, false]);
        }
    });

    it("an aborted signal ends the request (scenario: The caller stops its wait)", async () => {
        const arrived = Promise.withResolvers<null>();
        const left = Promise.withResolvers<null>();
        const silent = overServer((request) => {
            request.signal.addEventListener("abort", () => left.resolve(null));
            arrived.resolve(null);
            return new Promise<Response>(() => {});
        });
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(silent.stop);
        const controller = new AbortController();

        const embedded = silent.provider.embed(["alpha"], makeSession(), controller.signal);
        await arrived.promise;
        controller.abort();

        expect((await embedded)._unsafeUnwrapErr()).toMatchObject({ type: "provider", retryable: false });
        await left.promise;
        expect(silent.requests()).toBe(1);
        expect((await silent.provider.embed(["alpha"], makeSession(), controller.signal)).isErr()).toBe(true);
        expect(silent.requests()).toBe(1);
    });

    it("gives only vectors of the declared width, one for each text (scenarios: A vector of another width, A vector for each text)", async () => {
        const cases: [name: string, answer: unknown[], width: number | undefined][] = [
            ["wider", [[0.1, 0.2]], 2],
            ["empty", [[]], 0],
            ["no vector", [], undefined],
            ["one too many", [[0.1], [0.2]], undefined],
            ["null", [null], undefined],
            ["a text in a vector", [["x"]], undefined],
        ];
        for (const [name, answer, width] of cases) {
            const server = overServer(() => answerOf(...answer));
            const error = (await server.provider.embed(["alpha"], makeSession()))._unsafeUnwrapErr();
            await server.stop();
            expect([name, error.type, error.retryable, error.type === "provider" ? error.vectorWidth : null]).toEqual([name, "provider", false, width]);
        }
    });
});
