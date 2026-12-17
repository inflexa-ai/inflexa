import { describe, expect, test } from "bun:test";
import { ok } from "neverthrow";
import type { ClientOpts } from "../api.ts";
import type { AgentList } from "../../api/conversation.ts";
import {
    fetchAgents,
    fetchBackground,
    fetchConversation,
    fetchMessages,
    fetchThread,
    fetchThreads,
    interruptTurn,
    sendMessage,
    streamThread,
    streamThreadFromStart,
    withdrawMessage,
} from "../conversation.ts";
import { stopWork } from "../paused_work.ts";

const BASE = "http://127.0.0.1:8436";

/** Client opts with a fixed endpoint, whose fetch gives `respond()` and records each URL. */
function withFetch(respond: () => Response): { opts: ClientOpts; urls: string[] } {
    const urls: string[] = [];
    return {
        opts: {
            discover: () => ok({ baseUrl: BASE, token: "tok" }),
            fetch: (url) => {
                urls.push(url);
                return Promise.resolve(respond());
            },
        },
        urls,
    };
}

/** One request that the client sent: its method, its URL, and its `Last-Event-ID` header. */
type Sent = { method: string; url: string; lastEventId: string | null };

/** Client opts whose fetch gives `respond()` and records each request. */
function recording(respond: () => Response): { opts: ClientOpts; sent: Sent[] } {
    const sent: Sent[] = [];
    return {
        opts: {
            discover: () => ok({ baseUrl: BASE, token: "tok" }),
            fetch: (url, init) => {
                sent.push({
                    method: init.method ?? "GET",
                    url,
                    lastEventId: new Headers(init.headers).get("Last-Event-ID"),
                });
                return Promise.resolve(respond());
            },
        },
        sent,
    };
}

describe("the routes of the thread stream", () => {
    const T = `${BASE}/api/v1/analyses/a1/threads/t1`;

    test("streamThread reads GET {T}/stream, and sends the cursor as Last-Event-ID", async () => {
        const { opts, sent } = recording(() => new Response("", { headers: { "Content-Type": "text/event-stream" } }));
        (await streamThread("a1", "t1", "cursor-7", new AbortController().signal, opts))._unsafeUnwrap();
        (await streamThread("a1", "t1", null, new AbortController().signal, opts))._unsafeUnwrap();
        expect(sent.map((s) => [s.method, s.url, s.lastEventId])).toEqual([
            ["GET", `${T}/stream`, "cursor-7"],
            ["GET", `${T}/stream`, null],
        ]);
    });

    test("streamThreadFromStart reads GET {T}/stream?from=start with no Last-Event-ID", async () => {
        const { opts, sent } = recording(() => new Response("", { headers: { "Content-Type": "text/event-stream" } }));
        (await streamThreadFromStart("a1", "t1", new AbortController().signal, opts))._unsafeUnwrap();
        expect(sent.map((s) => [s.method, s.url, s.lastEventId])).toEqual([["GET", `${T}/stream?from=start`, null]]);
    });

    test("fetchAgents reads GET {T}/agents", async () => {
        const agents: AgentList = {
            agents: [
                {
                    handle: "planner",
                    kind: "planner",
                    threadId: "p1",
                    state: "idle",
                    generation: 2,
                    lastActiveAt: "2026-12-01T09:00:00.000Z",
                },
            ],
            total: 1,
            page: 0,
            perPage: 1,
            hasMore: false,
        };
        const { opts, sent } = recording(() => Response.json(agents));
        expect((await fetchAgents("a 1", "t1", opts))._unsafeUnwrap()).toEqual(agents);
        expect(sent.map((s) => [s.method, s.url])).toEqual([["GET", `${BASE}/api/v1/analyses/a%201/threads/t1/agents`]]);
    });

    test("fetchBackground reads GET {T}/background", async () => {
        const { opts, sent } = recording(() => Response.json({ items: [], total: 0, page: 0, perPage: 0, hasMore: false }));
        (await fetchBackground("a1", "t1", opts))._unsafeUnwrap();
        expect(sent.map((s) => [s.method, s.url])).toEqual([["GET", `${T}/background`]]);
    });

    test("withdrawMessage sends DELETE {T}/inbox/:messageId", async () => {
        const { opts, sent } = recording(() => Response.json({ kind: "withdrawn" }));
        expect((await withdrawMessage("a1", "t1", "m 1", opts))._unsafeUnwrap()).toEqual({
            kind: "withdrawn",
        });
        expect(sent.map((s) => [s.method, s.url])).toEqual([["DELETE", `${T}/inbox/m%201`]]);
    });

    test("interruptTurn sends POST {T}/turns/:turnId/interrupt", async () => {
        const { opts, sent } = recording(() => Response.json({ turnId: "turn-1", outcome: "sent" }, { status: 202 }));
        expect((await interruptTurn("a1", "t1", "turn-1", opts))._unsafeUnwrap()).toEqual({
            turnId: "turn-1",
            outcome: "sent",
        });
        expect(sent.map((s) => [s.method, s.url])).toEqual([["POST", `${T}/turns/turn-1/interrupt`]]);
    });

    test("stopWork sends POST {A}/work/:workId/stop", async () => {
        const { opts, sent } = recording(() => Response.json({ workId: "call-1", kind: "call" }));
        expect((await stopWork("a1", "call-1", opts))._unsafeUnwrap()).toEqual({
            workId: "call-1",
            kind: "call",
        });
        expect(sent.map((s) => [s.method, s.url])).toEqual([["POST", `${BASE}/api/v1/analyses/a1/work/call-1/stop`]]);
    });
});

describe("sendMessage", () => {
    test("posts the message id and the text to the chat route of the thread, and gives the disposition", async () => {
        const { opts, urls } = withFetch(() => Response.json({ messageId: "m-1", turnId: "turn-1", disposition: "queued" }, { status: 202 }));
        const sent = (await sendMessage("a 1", "t1", { messageId: "m-1", message: "hi" }, opts))._unsafeUnwrap();
        expect(sent).toEqual({ messageId: "m-1", turnId: "turn-1", disposition: "queued" });
        expect(urls).toEqual([`${BASE}/api/v1/analyses/a%201/threads/t1/chat`]);
    });

    test("a refusal is the `http` error of its JSON body", async () => {
        const { opts } = withFetch(() => Response.json({ error: "not_found", message: "Thread not found." }, { status: 404 }));
        const e = (await sendMessage("a1", "t1", { messageId: "m-1", message: "hi" }, opts))._unsafeUnwrapErr();
        expect(e).toEqual({
            type: "http",
            status: 404,
            body: { error: "not_found", message: "Thread not found." },
        });
    });
});

describe("fetchConversation", () => {
    test("reads GET {A}/conversation and returns the canonical conversation thread", async () => {
        const canonical = {
            id: "t-canon",
            resourceId: "a 1",
            threadType: "conversation" as const,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            runningTurnId: null,
            pendingAsks: 0,
            attention: null,
        };
        const { opts, urls } = withFetch(() => Response.json(canonical));
        expect((await fetchConversation("a 1", opts))._unsafeUnwrap()).toEqual(canonical);
        expect(urls).toEqual([`${BASE}/api/v1/analyses/a%201/conversation`]);
    });
});

describe("fetchThread", () => {
    test("an absent thread (404) is `null`, not an error", async () => {
        const { opts } = withFetch(() => Response.json({ error: "not_found", message: "Thread not found." }, { status: 404 }));
        expect((await fetchThread("a1", "t1", opts))._unsafeUnwrap()).toBeNull();
    });

    test("a different failure stays an error", async () => {
        const { opts } = withFetch(() => Response.json({ error: "unavailable", message: "starting", details: { phase: "starting" } }, { status: 503 }));
        expect((await fetchThread("a1", "t1", opts))._unsafeUnwrapErr()).toMatchObject({
            type: "http",
            status: 503,
        });
    });
});

describe("fetchThreads", () => {
    test("sends each filter that is set as a query value", async () => {
        const { opts, urls } = withFetch(() => Response.json({ threads: [], total: 0, page: 1, perPage: 5, hasMore: false }));
        (await fetchThreads("a1", { type: "report", parentThreadId: "p1", includeArchived: true }, { page: 1, perPage: 5 }, opts))._unsafeUnwrap();
        expect(urls).toEqual([`${BASE}/api/v1/analyses/a1/threads?page=1&perPage=5&type=report&parentThreadId=p1&includeArchived=true`]);
    });
});

describe("fetchMessages", () => {
    const EMPTY_PAGE = {
        messages: [],
        total: 0,
        page: 0,
        perPage: 20,
        hasMore: false,
        before: null,
    };

    test("sends no query value for an empty query", async () => {
        const { opts, urls } = withFetch(() => Response.json(EMPTY_PAGE));
        (await fetchMessages("a1", "t1", {}, opts))._unsafeUnwrap();
        expect(urls).toEqual([`${BASE}/api/v1/analyses/a1/threads/t1/messages`]);
    });

    test("sends the cursor and the limit that the query holds", async () => {
        const { opts, urls } = withFetch(() => Response.json(EMPTY_PAGE));
        (await fetchMessages("a1", "t1", { before: "42", limit: 100 }, opts))._unsafeUnwrap();
        expect(urls).toEqual([`${BASE}/api/v1/analyses/a1/threads/t1/messages?before=42&limit=100`]);
    });

    test("sends only the cursor when the query holds no limit", async () => {
        const { opts, urls } = withFetch(() => Response.json(EMPTY_PAGE));
        (await fetchMessages("a1", "t1", { before: "7" }, opts))._unsafeUnwrap();
        expect(urls).toEqual([`${BASE}/api/v1/analyses/a1/threads/t1/messages?before=7`]);
    });

    test("sends only the limit when the query holds no cursor", async () => {
        const { opts, urls } = withFetch(() => Response.json(EMPTY_PAGE));
        (await fetchMessages("a1", "t1", { limit: 5 }, opts))._unsafeUnwrap();
        expect(urls).toEqual([`${BASE}/api/v1/analyses/a1/threads/t1/messages?limit=5`]);
    });
});
