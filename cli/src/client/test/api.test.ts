import { describe, expect, test } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import { z } from "zod";

import { describeClientError, readSseFrames, request, setClientSurface, streamRequest, type ClientError, type ClientOpts } from "../api.ts";
import { respondWith } from "../../test_support/fake_fetch.ts";
import { awaitOk } from "../../test_support/result.ts";

const BASE = "http://127.0.0.1:8436";

const headersSchema = z.record(z.string(), z.string());

/** Client opts with a fixed endpoint, whose fetch gives `respond(url, init)` and records each call. */
function withFetch(respond: (url: string, init: RequestInit) => Promise<Response>): { opts: ClientOpts; calls: { url: string; init: RequestInit }[] } {
    const calls: { url: string; init: RequestInit }[] = [];
    return {
        opts: {
            discover: () => okAsync({ baseUrl: BASE, token: "tok" }),
            fetch: (url, init) => {
                calls.push({ url, init });
                return respond(url, init);
            },
        },
        calls,
    };
}

const json = (body: unknown, status = 200): Promise<Response> => Promise.resolve(Response.json(body, { status }));

/** The headers of a recorded call. `send` always builds them as a plain object, never as a `Headers` or an array. */
const headersOf = (call: { init: RequestInit } | undefined): Record<string, string> => headersSchema.parse(call?.init.headers ?? {});

/** A body stream that gives each of `chunks` as one read. */
function chunked(chunks: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    });
}

/** Collect each item of an SSE reader. */
async function collect<T>(frames: AsyncGenerator<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const frame of frames) out.push(frame);
    return out;
}

describe("request", () => {
    test("sends the bearer token and the JSON body, and gives the JSON of a success", async () => {
        const { opts, calls } = withFetch(() => json({ projects: [], total: 0 }));
        const result = await request<{ projects: string[]; total: number }>("POST", "/api/v1/projects", { body: { name: "p" } }, opts);
        expect(result._unsafeUnwrap()).toEqual({ projects: [], total: 0 });
        expect(calls[0]?.url).toBe(`${BASE}/api/v1/projects`);
        expect(calls[0]?.init.method).toBe("POST");
        expect(calls[0]?.init.body).toBe('{"name":"p"}');
        expect(headersOf(calls[0])).toMatchObject({ Authorization: "Bearer tok", "Content-Type": "application/json" });
    });

    test("a request with no body and no signal sends neither key, and adds no Content-Type", async () => {
        const { opts, calls } = withFetch(() => json({}));
        await awaitOk(request("GET", "/api/v1/server", {}, opts));
        expect(calls).toHaveLength(1);
        expect(Object.hasOwn(calls[0]?.init ?? {}, "body")).toBe(false);
        expect(Object.hasOwn(calls[0]?.init ?? {}, "signal")).toBe(false);
        expect(Object.hasOwn(headersOf(calls[0]), "Content-Type")).toBe(false);
        expect(headersOf(calls[0])).toEqual({ Authorization: "Bearer tok", Accept: "application/json" });
    });

    test("a Content-Type of the caller reaches a request with no body as it is", async () => {
        const { opts, calls } = withFetch(() => json({}));
        await awaitOk(request("GET", "/api/v1/server", { headers: { "Content-Type": "text/plain" } }, opts));
        expect(calls).toHaveLength(1);
        expect(headersOf(calls[0])["Content-Type"]).toBe("text/plain");
        expect(Object.hasOwn(calls[0]?.init ?? {}, "body")).toBe(false);
    });

    test("a request with a body and a signal sends both keys with their values, and the JSON Content-Type", async () => {
        const controller = new AbortController();
        const { opts, calls } = withFetch(() => json({}));
        await awaitOk(request("POST", "/api/v1/projects", { body: { name: "p" }, signal: controller.signal }, opts));
        expect(calls).toHaveLength(1);
        expect(Object.hasOwn(calls[0]?.init ?? {}, "body")).toBe(true);
        expect(calls[0]?.init.body).toBe('{"name":"p"}');
        expect(Object.hasOwn(calls[0]?.init ?? {}, "signal")).toBe(true);
        expect(calls[0]?.init.signal).toBe(controller.signal);
        expect(Object.hasOwn(headersOf(calls[0]), "Content-Type")).toBe(true);
        expect(headersOf(calls[0])["Content-Type"]).toBe("application/json");
    });

    test("an error status with an ApiError body is an `http` error", async () => {
        const { opts } = withFetch(() => json({ error: "busy", message: "a turn runs", details: { reasons: ["turn"] } }, 409));
        const e = (await request("DELETE", "/api/v1/analyses/a", {}, opts))._unsafeUnwrapErr();
        expect(e).toEqual({ type: "http", status: 409, body: { error: "busy", message: "a turn runs", details: { reasons: ["turn"] } } });
    });

    test("scenario: The title of a plan holds an escape sequence", async () => {
        const run = { planTitle: "Mel\u001b]0;x\u0007anoma", steps: [{ name: "QC\u009b31m", attempts: 1, error: null }], byStep: { "s\u001b1": true } };
        const { opts } = withFetch(() => json(run));
        expect((await request("GET", "/x", {}, opts))._unsafeUnwrap()).toEqual({
            planTitle: "Mel]0;xanoma",
            steps: [{ name: "QC31m", attempts: 1, error: null }],
            byStep: { s1: true },
        });
    });

    test("scenario: Text with more than one line and with joiners", async () => {
        const body = { text: "a\n\tb \u2014 \u{1f468}\u200d\u{1f469} \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645" };
        const { opts } = withFetch(() => json(body));
        expect((await request("GET", "/x", {}, opts))._unsafeUnwrap()).toEqual(body);
    });

    test("scenario: A bidi override and a line separator", async () => {
        const { opts } = withFetch(() => json({ path: "report\u202Efdp.exe", text: "a\u2028b" }));
        expect((await request("GET", "/x", {}, opts))._unsafeUnwrap()).toEqual({ path: "reportfdp.exe", text: "a\nb" });
    });

    test("the details of an error are clean, for a request and for a stream that the server refuses", async () => {
        const body = { error: "conflict", message: "Busy.", details: { "run\u001b": "r\u001b[2J1" } };
        const expected: ClientError = { type: "http", status: 409, body: { error: "conflict", message: "Busy.", details: { run: "r[2J1" } } };
        const { opts } = withFetch(() => json(body, 409));
        expect((await request("GET", "/x", {}, opts))._unsafeUnwrapErr()).toEqual(expected);
        expect((await streamRequest("GET", "/x", {}, opts))._unsafeUnwrapErr()).toEqual(expected);
    });

    test("an answer of any depth that JSON.parse reads is clean", async () => {
        const depth = 100_000;
        const { opts } = withFetch(() => Promise.resolve(new Response(`${"[".repeat(depth)}"\\u001bx"${"]".repeat(depth)}`)));
        let value: unknown = (await request("GET", "/x", {}, opts))._unsafeUnwrap();
        while (Array.isArray(value)) value = value[0];
        expect(value).toBe("x");
    });

    test.each([['{"a\\u0007":1,"a":2}'], ['{"a":1,"a\\u0007":2}'], ['{"a\\u0007":1,"a\\u0008":2}']])(
        "scenario: Two property names that differ only in a control character: %s",
        async (text) => {
            const { opts } = withFetch(() => Promise.resolve(new Response(text)));
            expect((await request("GET", "/x", {}, opts))._unsafeUnwrapErr()).toMatchObject({ type: "bad_json", status: 200 });
        },
    );

    test("a property name that becomes __proto__ is a plain property", async () => {
        const { opts } = withFetch(() => Promise.resolve(new Response('{"__pr\\u0000oto__":{"polluted":true}}')));
        const body = (await request<{ polluted?: boolean }>("GET", "/x", {}, opts))._unsafeUnwrap();
        expect(Object.keys(body)).toEqual(["__proto__"]);
        expect(body.polluted).toBeUndefined();
    });

    test("the text of an error is one line with no control character", async () => {
        const refused = withFetch(() => json({ error: "conflict", message: "The \u001b[31mname\nis taken." }, 409));
        expect((await request("GET", "/x", {}, refused.opts))._unsafeUnwrapErr()).toMatchObject({ type: "http", body: { message: "The [31mname is taken." } });
        const page = withFetch(() => Promise.resolve(new Response("<p>\u001b]0;x\u0007</p>")));
        expect((await request("GET", "/x", {}, page.opts))._unsafeUnwrapErr()).toMatchObject({ type: "bad_json", detail: "<p>]0;x</p>" });
        const frames = await collect(readSseFrames(chunked(["data: \u001b[31mred\n\n"]), BASE));
        expect(frames.map((frame) => frame._unsafeUnwrapErr())).toMatchObject([{ type: "bad_json", detail: "[31mred" }]);
    });

    test("a body that is not JSON, or an error body that is not an ApiError, is `bad_json`", async () => {
        const text = withFetch(respondWith("<html>proxy</html>", { status: 200 }));
        expect((await request("GET", "/x", {}, text.opts))._unsafeUnwrapErr()).toMatchObject({ type: "bad_json", status: 200, detail: "<html>proxy</html>" });

        const foreign = withFetch(() => json({ error: "made_up_code", message: "?" }, 400));
        expect((await request("GET", "/x", {}, foreign.opts))._unsafeUnwrapErr()).toMatchObject({ type: "bad_json", status: 400 });
    });

    describe("the error body schema", () => {
        const notAnApiError = "the error body is not an API error";

        test("an `error` code outside the closed set is `bad_json`", async () => {
            const { opts } = withFetch(() => json({ error: "made_up_code", message: "a turn runs" }, 409));
            const e = (await request("GET", "/x", {}, opts))._unsafeUnwrapErr();
            expect(e).toEqual({ type: "bad_json", status: 409, detail: notAnApiError });
        });

        test("a `message` that is not a string is `bad_json`", async () => {
            const { opts } = withFetch(() => json({ error: "busy", message: 7 }, 409));
            const e = (await request("GET", "/x", {}, opts))._unsafeUnwrapErr();
            expect(e).toEqual({ type: "bad_json", status: 409, detail: notAnApiError });
        });

        test("a body that is not an object is `bad_json`", async () => {
            for (const body of [null, "busy", 409, ["busy"]]) {
                const { opts } = withFetch(() => json(body, 409));
                const e = (await request("GET", "/x", {}, opts))._unsafeUnwrapErr();
                expect(e).toEqual({ type: "bad_json", status: 409, detail: notAnApiError });
            }
        });

        test("a body with an extra key and a `details` value is an `http` error with the body unchanged", async () => {
            const body = { error: "busy", message: "a turn runs", details: { reasons: ["turn"] }, requestId: "r-1" } as const;
            const { opts } = withFetch(() => json(body, 409));
            const e = (await request("GET", "/x", {}, opts))._unsafeUnwrapErr();
            expect(e).toEqual({ type: "http", status: 409, body });
        });
    });

    test("no discovery file is `unreachable` before any fetch", async () => {
        const calls: string[] = [];
        const opts: ClientOpts = {
            discover: () => errAsync({ type: "unreachable", reason: "not_running", baseUrl: BASE, cause: null }),
            fetch: (url) => {
                calls.push(url);
                return json({});
            },
        };
        expect((await request("GET", "/api/v1/server", {}, opts))._unsafeUnwrapErr()).toMatchObject({ type: "unreachable", reason: "not_running" });
        expect(calls).toEqual([]);
    });

    test("a refused connection is `unreachable`, and an abort of the caller is `aborted`", async () => {
        const refused = withFetch(() => Promise.reject(new Error("ECONNREFUSED")));
        expect((await request("GET", "/api/v1/server", {}, refused.opts))._unsafeUnwrapErr()).toMatchObject({
            type: "unreachable",
            reason: "connection_failed",
        });

        const controller = new AbortController();
        controller.abort();
        const aborted = withFetch(() => Promise.reject(new DOMException("aborted", "AbortError")));
        expect((await request("GET", "/api/v1/server", { signal: controller.signal }, aborted.opts))._unsafeUnwrapErr()).toEqual({ type: "aborted" });
    });
});

describe("describeClientError", () => {
    test("an unreachable server says that a client starts one, and names the command that shows it", () => {
        // A client starts the server itself, thus the message names no start command.
        const refused: ClientError = { type: "unreachable", reason: "connection_failed", baseUrl: BASE, cause: null };
        const notRunning: ClientError = { type: "unreachable", reason: "not_running", baseUrl: BASE, cause: null };
        for (const e of [refused, notRunning]) {
            expect(describeClientError(e)).toContain("starts it");
            expect(describeClientError(e)).toContain("`inflexa server status`");
            expect(describeClientError(e)).not.toContain("`inflexa server start`");
        }
    });

    test("inside the chat, an unreachable server names the dialog of the chat and any inflexa command", () => {
        // A send of the chat does not start a server: it offers the start in a dialog.
        setClientSurface("chat");
        try {
            const refused: ClientError = { type: "unreachable", reason: "connection_failed", baseUrl: BASE, cause: null };
            expect(describeClientError(refused)).toContain("This chat offers to start it, and each `inflexa` command starts it too.");
            expect(describeClientError(refused)).not.toContain("The next inflexa command");
        } finally {
            setClientSurface("command");
        }
    });

    test("an http error carries the message, the status, and the code of the body", () => {
        expect(describeClientError({ type: "http", status: 409, body: { error: "conflict", message: "The name is taken." } })).toBe(
            "The name is taken. (HTTP 409 conflict)",
        );
    });
});

describe("readSseFrames", () => {
    test("parses each `data:` frame, skips the open and ping comments, and joins a frame split across reads", async () => {
        const body = chunked([': open\n\n: ping\n\ndata: {"type":"a"', "}\n\n: ping\n\n", 'data: {"type":"b"}\r\n\r\n']);
        const frames = await collect(readSseFrames<{ type: string }>(body, BASE));
        expect(frames.map((f) => f._unsafeUnwrap())).toEqual([{ type: "a" }, { type: "b" }]);
    });

    test("scenario: A stream frame holds an escape sequence", async () => {
        const body = chunked([`data: ${JSON.stringify({ type: "log", line: "\u001b[31mred\u009b0m\r\n10%\r20%" })}\n\n`]);
        const frames = await collect(readSseFrames(body, BASE));
        expect(frames.map((f) => f._unsafeUnwrap())).toEqual([{ type: "log", line: "[31mred0m\n10%\n20%" }]);
    });

    test("a frame that is not JSON is a `bad_json` item, and the reader continues", async () => {
        const frames = await collect(readSseFrames<{ type: string }>(chunked(["data: not json\n\n", 'data: {"type":"ok"}\n\n']), BASE));
        expect(frames[0]?._unsafeUnwrapErr()).toMatchObject({ type: "bad_json" });
        expect(frames[1]?._unsafeUnwrap()).toEqual({ type: "ok" });
    });

    test("a broken connection is one `connection_failed` item, then the end", async () => {
        const broken = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('data: {"type":"a"}\n\n'));
                controller.error(new Error("socket closed"));
            },
        });
        const frames = await collect(readSseFrames<{ type: string }>(broken, BASE));
        expect(frames.at(-1)?._unsafeUnwrapErr()).toMatchObject({ type: "unreachable", reason: "connection_failed" });
    });
});

describe("streamRequest", () => {
    test("an open stream gives its frames, and asks for an event stream", async () => {
        const { opts, calls } = withFetch(() =>
            Promise.resolve(
                new Response(chunked(['data: {"type":"start"}\n\n', 'data: {"type":"finish"}\n\n']), { headers: { "Content-Type": "text/event-stream" } }),
            ),
        );
        const frames = (
            await streamRequest<{ type: string }>("POST", "/api/v1/analyses/a/chat", { body: { threadId: "t", message: "hi" } }, opts)
        )._unsafeUnwrap();
        expect((await collect(frames)).map((f) => f._unsafeUnwrap().type)).toEqual(["start", "finish"]);
        expect(headersOf(calls[0])).toMatchObject({ Accept: "text/event-stream" });
    });

    test("a refusal before the first frame is an `http` error on the result", async () => {
        const { opts } = withFetch(() => json({ error: "not_found", message: "No thread t in this analysis." }, 404));
        const e = (await streamRequest("POST", "/api/v1/analyses/a/chat", {}, opts))._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "http", status: 404, body: { error: "not_found" } });
    });
});
