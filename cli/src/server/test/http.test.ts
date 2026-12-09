import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import type { BootStepRunning, ServerBootState } from "../../api/server.ts";
import { errorBody } from "../../test_support/response_body.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, listEnvelope, loggedPath, parseCount, parsePage, requireRuntime, sseResponse, type ServerEnv } from "../http.ts";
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

describe("loggedPath", () => {
    test("the token after the grant segment becomes `<token>`", () => {
        expect(loggedPath("/report-sessions/a1/t1/.grant/abc123/assets/fig.png")).toBe("/report-sessions/a1/t1/.grant/<token>/assets/fig.png");
    });

    test("a path with no grant segment, or with nothing after it, stays as it is", () => {
        expect(loggedPath("/api/v1/analyses/a1")).toBe("/api/v1/analyses/a1");
        expect(loggedPath("/report-sessions/a1/t1/.grant")).toBe("/report-sessions/a1/t1/.grant");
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
