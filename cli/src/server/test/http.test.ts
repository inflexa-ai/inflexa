import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";

import type { BootStepRunning, ServerBootState } from "../../api/server.ts";
import { errorBody } from "../../test_support/response_body.ts";
import type { ServerBoot } from "../boot.ts";
import {
    apiError,
    listEnvelope,
    MAX_BODY_BYTES,
    parseCount,
    parsePage,
    readBody,
    requireRuntime,
    sseResponse,
    type ReadBodyOpts,
    type ServerEnv,
} from "../http.ts";
import { present } from "../../lib/present.ts";
import { describeCause } from "../../lib/cause.ts";

describe("apiError", () => {
    test("each code gets its status, and `details` only when given", async () => {
        const app = new Hono();
        app.get("/plain", (c) => apiError(c, "not_found", "gone"));
        app.get("/detailed", (c) => apiError(c, "busy", "work runs", { reasons: ["turn"] }));
        app.get("/down", (c) => apiError(c, "unavailable", "starting", { phase: "starting" }));

        const plain = await app.request("/plain");
        expect(plain.status).toBe(404);
        expect(await plain.json()).toEqual({ error: "not_found", message: "gone" });

        const detailed = await app.request("/detailed");
        expect(detailed.status).toBe(409);
        expect(await detailed.json()).toEqual({ error: "busy", message: "work runs", details: { reasons: ["turn"] } });

        expect((await app.request("/down")).status).toBe(503);
    });
});

describe("readBody", () => {
    const CHUNK_BYTES = 64 * 1024;

    /** A JSON body of exactly `bytes` bytes: `{"a":"x…x"}`. */
    function bodyOf(bytes: number): string {
        return JSON.stringify({ a: "x".repeat(bytes - '{"a":""}'.length) });
    }

    /** A route that reads `{a}` with `opts`, and the count of the reads that passed `readBody`. */
    function bodyRoute(opts: ReadBodyOpts = {}): { app: Hono; reads: () => number } {
        let reads = 0;
        const app = new Hono().post("/", async (c) => {
            const body = await readBody(c, z.object({ a: z.string() }).partial(), opts);
            if (body.isErr()) return body.error;
            reads += 1;
            return c.json({ bytes: body.value.a?.length ?? 0 });
        });
        return { app, reads: () => reads };
    }

    /**
     * A body stream of `CHUNK_BYTES` chunks of spaces, up to four times the default limit, and the bytes that it gave and
     * whether its reader cancelled it. The end is far past the limit, and it keeps a read with no limit from a hang.
     */
    function chunkedBody(): { stream: ReadableStream<Uint8Array>; given: () => number; cancelled: () => boolean } {
        let given = 0;
        let cancelled = false;
        const chunk = new Uint8Array(CHUNK_BYTES).fill(0x20);
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (given >= 4 * MAX_BODY_BYTES) return controller.close();
                given += CHUNK_BYTES;
                controller.enqueue(chunk);
            },
            cancel() {
                cancelled = true;
            },
        });
        return { stream, given: () => given, cancelled: () => cancelled };
    }

    const post = (body: BodyInit, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", headers, body });

    test("scenario: a body above the limit — 413 `body_too_large`, and the route makes no change", async () => {
        const route = bodyRoute();

        const response = await route.app.request("/", post(bodyOf(MAX_BODY_BYTES + 1)));

        expect(response.status).toBe(413);
        expect(await errorBody(response)).toEqual({ error: "body_too_large", message: `The body is larger than ${MAX_BODY_BYTES} bytes.` });
        expect(route.reads()).toBe(0);
    });

    test("scenario: a body at the limit — the route reads the body", async () => {
        const route = bodyRoute();

        const response = await route.app.request("/", post(bodyOf(MAX_BODY_BYTES)));

        expect(response.status).toBe(200);
        expect(route.reads()).toBe(1);
    });

    test("a `Content-Length` above the limit refuses before the first read of the body", async () => {
        const route = bodyRoute();
        const body = chunkedBody();

        const response = await route.app.request("/", post(body.stream, { "Content-Length": String(MAX_BODY_BYTES + 1) }));

        expect(response.status).toBe(413);
        expect(body.given()).toBeLessThanOrEqual(CHUNK_BYTES);
        expect(route.reads()).toBe(0);
    });

    test("scenario: a body with no length — the read stops at the limit, and the stream is cancelled", async () => {
        const route = bodyRoute();
        const body = chunkedBody();

        const response = await route.app.request("/", post(body.stream));

        expect(response.status).toBe(413);
        expect((await errorBody(response)).error).toBe("body_too_large");
        expect(body.cancelled()).toBe(true);
        // The reader holds the limit and the chunk that goes past it. The stream can queue one chunk more.
        expect(body.given()).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * CHUNK_BYTES);
        expect(route.reads()).toBe(0);
    });

    test("`maxBytes` sets the limit of one route, above and below the default", async () => {
        const larger = bodyRoute({ maxBytes: 2 * MAX_BODY_BYTES });
        expect((await larger.app.request("/", post(bodyOf(2 * MAX_BODY_BYTES)))).status).toBe(200);
        expect((await larger.app.request("/", post(bodyOf(2 * MAX_BODY_BYTES + 1)))).status).toBe(413);

        const smaller = bodyRoute({ maxBytes: 16 });
        expect((await smaller.app.request("/", post(bodyOf(16)))).status).toBe(200);
        expect((await smaller.app.request("/", post(bodyOf(17)))).status).toBe(413);
    });

    test("the limit counts bytes, not characters", async () => {
        const route = bodyRoute({ maxBytes: 16 });
        // 13 characters, and 18 bytes in UTF-8.
        const response = await route.app.request("/", post(JSON.stringify({ a: "é".repeat(5) })));
        expect(response.status).toBe(413);
    });

    test("an optional route reads a blank body as `{}`, and a body that is not JSON is 400 `invalid_json`", async () => {
        const route = bodyRoute({ optional: true });
        expect(await (await route.app.request("/", post("  \n"))).json()).toEqual({ bytes: 0 });
        expect((await errorBody(await route.app.request("/", post("{ not json")))).error).toBe("invalid_json");
    });

    test("a body whose read fails is 400 `invalid_json`", async () => {
        const route = bodyRoute();
        const failing = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.error(new Error("the client went away"));
            },
        });

        const response = await route.app.request("/", post(failing));

        expect(response.status).toBe(400);
        expect((await errorBody(response)).error).toBe("invalid_json");
    });

    test("validation error details stay bounded even when a request has many invalid elements", async () => {
        const listSchema = z.object({ items: z.array(z.string()) });
        const app = new Hono();
        app.post("/", async (c) => {
            const parsed = await readBody(c, listSchema);
            return parsed.match(
                (v) => c.json(v),
                (res) => res,
            );
        });
        const response = await app.request("/", post(JSON.stringify({ items: Array.from({ length: 50_000 }, () => 1) })));
        expect(response.status).toBe(400);
        const raw = await response.text();
        expect(raw.length).toBeLessThan(16 * 1024);
        const detailsSchema = z.object({
            error: z.string(),
            details: z.object({ formErrors: z.array(z.string()), fieldErrors: z.record(z.string(), z.array(z.string())) }),
        });
        const body = JSON.parseWith(raw, detailsSchema);
        expect(body?.error).toBe("validation_error");
        expect(Array.isArray(body?.details.formErrors)).toBe(true);
        expect(body?.details.fieldErrors.items?.length ?? 0).toBeGreaterThan(0);
    });

    test("validation error details handle reserved object keys safely", async () => {
        const recordSchema = z.record(z.string(), z.string());
        const app = new Hono();
        app.post("/", async (c) => {
            const parsed = await readBody(c, recordSchema);
            return parsed.match(
                (v) => c.json(v),
                (res) => res,
            );
        });
        const response = await app.request("/", post('{"constructor":1,"toString":2}'));
        expect(response.status).toBe(400);
        const body = JSON.parseWith(
            await response.text(),
            z.object({ error: z.string(), details: z.object({ fieldErrors: z.record(z.string(), z.array(z.string())) }) }),
        );
        expect(body?.error).toBe("validation_error");
        expect(Object.hasOwn(body?.details.fieldErrors ?? {}, "constructor")).toBe(true);
        expect(Object.hasOwn(body?.details.fieldErrors ?? {}, "toString")).toBe(true);
        expect(body?.details.fieldErrors.constructor?.length ?? 0).toBeGreaterThan(0);
        expect(body?.details.fieldErrors.toString?.length ?? 0).toBeGreaterThan(0);
    });

    test("over a real listener, a chunked body and a `Content-Length` body above the limit get the JSON 413, and a body at the limit gets 200", async () => {
        const route = bodyRoute();
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: route.app.fetch });
        const url = `http://127.0.0.1:${present(server.port, "the port of the test server")}/`;
        const outcome = (init: RequestInit): Promise<string> =>
            fetch(url, init).then(
                async (response) => `${response.status} ${await response.text()}`,
                (cause: unknown) => `failed: ${describeCause(cause)}`,
            );
        try {
            expect(await outcome(post(chunkedBody().stream))).toBe(
                `413 ${JSON.stringify({ error: "body_too_large", message: `The body is larger than ${MAX_BODY_BYTES} bytes.` })}`,
            );
            // A body with a `Content-Length` above the limit is refused before its read, and the server still serves.
            expect(await outcome(post(bodyOf(MAX_BODY_BYTES + 1)))).toBe(
                `413 ${JSON.stringify({ error: "body_too_large", message: `The body is larger than ${MAX_BODY_BYTES} bytes.` })}`,
            );
            expect(await outcome(post(bodyOf(MAX_BODY_BYTES)))).toBe(`200 ${JSON.stringify({ bytes: MAX_BODY_BYTES - '{"a":""}'.length })}`);
            expect(route.reads()).toBe(1);
        } finally {
            await server.stop(true);
        }
    });
});

describe("parsePage", () => {
    test("no values give page 0 and the default perPage", () => {
        expect(parsePage(undefined, undefined)).toEqual({ page: 0, perPage: 100 });
    });

    test("valid values pass through", () => {
        expect(parsePage("3", "25")).toEqual({ page: 3, perPage: 25 });
    });

    test("a bad value falls back to its default, never an error", () => {
        expect(parsePage("-1", "abc")).toEqual({ page: 0, perPage: 100 });
        expect(parsePage("1.5", "0")).toEqual({ page: 0, perPage: 100 });
    });

    test("a page whose offset is past the safe integers falls back to page 0", () => {
        expect(parsePage("99999999999999999999", "200")).toEqual({ page: 0, perPage: 200 });
        expect(parsePage(String(Math.floor(Number.MAX_SAFE_INTEGER / 200)), "200")).toEqual({ page: Math.floor(Number.MAX_SAFE_INTEGER / 200), perPage: 200 });
    });

    test("a perPage above the cap gives the cap", () => {
        expect(parsePage("0", "5000")).toEqual({ page: 0, perPage: 200 });
    });
});

describe("parseCount", () => {
    test("a positive integer passes, a larger value than the cap gives the cap, and any other value gives the fallback", () => {
        expect(parseCount("5", 10)).toBe(5);
        expect(parseCount("1000", 10)).toBe(200);
        for (const value of [undefined, "", "0", "-1", "2.5", "abc"]) expect(parseCount(value, 10)).toBe(10);
    });

    test("a maximum that the caller names replaces the default cap, and a fallback above it is cut to it", () => {
        expect(parseCount("500", 20, 100)).toBe(100);
        expect(parseCount("100", 20, 100)).toBe(100);
        expect(parseCount("7", 20, 100)).toBe(7);
        expect(parseCount("300", 20, 1000)).toBe(300);
        expect(parseCount("abc", 20, 100)).toBe(20);
        expect(parseCount("abc", 20, 5)).toBe(5);
    });
});

describe("listEnvelope", () => {
    test("the items go under the resource key, with the paging fields", () => {
        expect(listEnvelope("threads", ["a", "b"], 5, { page: 0, perPage: 2 })).toEqual({ threads: ["a", "b"], total: 5, page: 0, perPage: 2, hasMore: true });
    });

    test("the last page has no more", () => {
        expect(listEnvelope("runs", ["e"], 5, { page: 2, perPage: 2 }).hasMore).toBe(false);
        expect(listEnvelope("runs", [], 0, { page: 0, perPage: 100 }).hasMore).toBe(false);
    });
});

describe("requireRuntime", () => {
    const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;
    // The middleware only passes the handle on, so a stand-in object is enough to prove that it arrives.
    type Handle = { readonly tag: string };
    const runtime: Handle = { tag: "runtime" };

    function startingState(step: BootStepRunning | null): ServerBootState {
        return { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step, done: [] } };
    }

    function bootIn(state: ServerBootState, rt: Handle | null): ServerBoot<Handle> {
        return { state: () => state, runtime: () => rt, start: () => Promise.resolve() };
    }

    function appFor(boot: ServerBoot<Handle>): Hono<ServerEnv<Handle>> {
        const app = new Hono<ServerEnv<Handle>>();
        app.get("/needs", requireRuntime(boot), (c) => c.json({ same: c.get("runtime") === runtime }));
        return app;
    }

    test("503 `unavailable` with details.phase while the boot is starting or failed", async () => {
        const starting = await appFor(bootIn(startingState(null), null)).request("/needs");
        expect(starting.status).toBe(503);
        expect(await starting.json()).toMatchObject({ error: "unavailable", details: { phase: "starting" } });

        const failedState: ServerBootState = {
            ...identity,
            phase: "failed",
            bootError: { code: "infra_unready", message: "y", detailLines: [] },
            attemptStartedAt: identity.startedAt,
            failedAt: identity.startedAt,
            failedStep: null,
        };
        const failed = await appFor(bootIn(failedState, null)).request("/needs");
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({ error: "unavailable", details: { phase: "failed" } });
    });

    test("details.step names the step that runs in `starting`, and is null before the first step", async () => {
        const before = await appFor(bootIn(startingState(null), null)).request("/needs");
        expect(await before.json()).toMatchObject({ details: { phase: "starting", step: null } });

        const running = await appFor(bootIn(startingState({ id: "images", startedAt: identity.startedAt }), null)).request("/needs");
        expect(running.status).toBe(503);
        expect(await running.json()).toMatchObject({ error: "unavailable", details: { phase: "starting", step: "images" } });
    });

    test("details.step is the failed step in `failed`", async () => {
        const failedAtContainers: ServerBootState = {
            ...identity,
            phase: "failed",
            bootError: { code: "infra_unready", message: "y", detailLines: [] },
            attemptStartedAt: identity.startedAt,
            failedAt: identity.startedAt,
            failedStep: "containers",
        };
        const failed = await appFor(bootIn(failedAtContainers, null)).request("/needs");
        expect(await failed.json()).toMatchObject({ details: { phase: "failed", step: "containers" } });

        const beforeSteps = await appFor(bootIn({ ...failedAtContainers, failedStep: null }, null)).request("/needs");
        expect(await beforeSteps.json()).toMatchObject({ details: { phase: "failed", step: null } });
    });

    test("the 503 message gives a person the phase and the command to run, not an API route", async () => {
        const starting = await errorBody(appFor(bootIn(startingState(null), null)).request("/needs"));
        expect(starting.message).toContain("phase `starting`");

        const signIn: ServerBootState = {
            ...identity,
            phase: "failed",
            bootError: { code: "sign_in_required", message: "No provider login.", detailLines: [] },
            attemptStartedAt: identity.startedAt,
            failedAt: identity.startedAt,
            failedStep: null,
        };
        const signInMessage = (await errorBody(appFor(bootIn(signIn, null)).request("/needs"))).message;
        expect(signInMessage).toContain("phase `failed`");
        expect(signInMessage).toContain("No provider login.");
        expect(signInMessage).toContain("boots again after the sign-in");

        const other: ServerBootState = {
            ...identity,
            phase: "failed",
            bootError: { code: "infra_unready", message: "Docker is not running.", detailLines: [] },
            attemptStartedAt: identity.startedAt,
            failedAt: identity.startedAt,
            failedStep: null,
        };
        const otherMessage = (await errorBody(appFor(bootIn(other, null)).request("/needs"))).message;
        expect(otherMessage).toContain("Docker is not running.");
        expect(otherMessage).toContain("Then run `inflexa up`");
        for (const message of [starting.message, signInMessage, otherMessage]) expect(message).not.toContain("/api/v1/");
    });

    test("a runtime route during setup: 503 `unavailable` with details.phase `setup_required`, details.step null, and the missing steps in the message", async () => {
        const setupRequired: ServerBootState = { ...identity, phase: "setup_required", missing: ["engine", "postgres"], postgresJob: null };
        const response = await appFor(bootIn(setupRequired, null)).request("/needs");
        expect(response.status).toBe(503);
        const body = await errorBody(response);
        expect(body).toMatchObject({ error: "unavailable", details: { phase: "setup_required", step: null } });
        expect(body.message).toContain("phase `setup_required`");
        expect(body.message).toContain("Missing: engine, postgres.");
        expect(body.message).toContain("Finish these setup steps in Inflexa Pro or in the chat.");
        expect(body.message).not.toContain("/api/v1/");
        // A GUI shows the message, and a browser has no terminal: the message names no command.
        expect(body.message).not.toContain("inflexa ");
    });

    test("a runtime route while an `inflexa setup` run holds the boot: the message says that the server boots when the run ends", async () => {
        // A GUI shows the message, thus it names the run as a fact and gives no command to run.
        const waiting: ServerBootState = { ...identity, phase: "setup_required", missing: ["terminal_setup"], postgresJob: null };
        const body = await errorBody(await appFor(bootIn(waiting, null)).request("/needs"));
        expect(body.message).toBe(
            "The Inflexa server needs setup before it boots its runtime (phase `setup_required`). Missing: terminal_setup.\n" +
                "  An `inflexa setup` run holds the settings that the boot reads. The server boots when that run ends.",
        );
    });

    test("a ready boot hands the runtime to the handler", async () => {
        const readyState: ServerBootState = { ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } };
        const response = await appFor(bootIn(readyState, runtime)).request("/needs");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ same: true });
    });
});

/** Read the whole body of an SSE response as text. */
async function readAll(response: Response): Promise<string> {
    return await new Response(response.body).text();
}

describe("sseResponse", () => {
    test("the stream opens with the `: open` comment, each frame is one `data:` line of JSON and a blank line, and the stream closes when the producer settles", async () => {
        const response = sseResponse((writer) =>
            Promise.try(() => {
                writer.send({ type: "a", n: 1 });
                writer.send({ type: "b" });
            }),
        );
        expect(response.headers.get("Content-Type")).toBe("text/event-stream");
        expect(response.headers.get("Cache-Control")).toBe("no-cache");
        expect(await readAll(response)).toBe(': open\n\ndata: {"type":"a","n":1}\n\ndata: {"type":"b"}\n\n');
    });

    test("a quiet stream sends the `: ping` comment on the interval", async () => {
        const response = sseResponse(
            async (writer) => {
                await Promise.sleep(40);
                writer.send({ type: "done" });
            },
            { pingMs: 10, headers: { "Inflexa-Turn-Id": "t-1" } },
        );
        expect(response.headers.get("Inflexa-Turn-Id")).toBe("t-1");
        const text = await readAll(response);
        expect(text).toContain(": ping\n\n");
        expect(text.endsWith('data: {"type":"done"}\n\n')).toBe(true);
    });

    test("a rejected producer closes the stream after the frames it sent", async () => {
        const response = sseResponse((writer) =>
            Promise.try(() => {
                writer.send({ type: "first" });
                throw new Error("producer broke");
            }),
        );
        expect(await readAll(response)).toBe(': open\n\ndata: {"type":"first"}\n\n');
    });

    test("a client disconnect aborts the signal of the producer, and a later send does nothing", async () => {
        let laterSend: Promise<"sent" | "threw"> = Promise.resolve("threw");
        const response = sseResponse(async (writer) => {
            writer.send({ type: "first" });
            laterSend = new Promise((resolve) =>
                writer.signal.addEventListener("abort", () => {
                    try {
                        writer.send({ type: "after the disconnect" });
                        resolve("sent");
                    } catch {
                        resolve("threw");
                    }
                }),
            );
            await laterSend;
        });
        // `sseResponse` always gives a stream body.
        const reader = present(response.body).getReader();
        await reader.read();
        await reader.cancel();
        expect(await laterSend).toBe("sent");
    });

    test("over a real listener, the client gets the response headers before the first frame", async () => {
        // The headers carry the id that a client needs to abort a turn, thus they cannot wait for the first frame.
        let releaseFirstFrame: () => void = () => undefined;
        const firstFrame = new Promise<void>((resolve) => {
            releaseFirstFrame = resolve;
        });
        const app = new Hono().get("/", () =>
            sseResponse(
                async (writer) => {
                    await firstFrame;
                    writer.send({ type: "first" });
                },
                { pingMs: 60_000, headers: { "Inflexa-Turn-Id": "t-1" } },
            ),
        );
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
        const headers = fetch(`http://127.0.0.1:${present(server.port, "the port of the test server")}/`).then(
            async (response) => {
                const turnId = response.headers.get("Inflexa-Turn-Id");
                await response.body?.cancel();
                return turnId;
            },
            (cause: unknown) => `the request failed: ${describeCause(cause)}`,
        );
        try {
            const first = await Promise.race([headers, Promise.sleep(1_000).then(() => "no response headers 1 s after the request")]);
            expect(first).toBe("t-1");
        } finally {
            releaseFirstFrame();
            await headers;
            await server.stop(true);
        }
    });
});
