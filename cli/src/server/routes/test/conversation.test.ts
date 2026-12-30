import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { err, errAsync, ok, okAsync, type ResultAsync } from "neverthrow";
import {
    envelopeDisplayMessages,
    type AnswerOutcome,
    type AskGateway,
    type AskReply,
    decodeThreadCursor,
    encodeThreadCursor,
    type BackgroundItem,
    type ChatTurns,
    type DbError,
    type LoadPageOptions,
    type PendingAsk,
    type ReportPageState,
    type StoredMessage,
    type Thread,
    type ThreadPage,
    type ThreadCursor,
    type ThreadEvent,
    type ThreadStore,
    type TurnPage,
} from "@inflexa-ai/harness";
import { toChatFrame } from "@inflexa-ai/harness/contracts/index.js";
import { FileViewSchema } from "@inflexa-ai/harness/contracts/view.js";
import { fileReferenceCard, liveViewOf } from "@inflexa-ai/harness/memory/card-builders.js";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { z } from "zod";

import type { ServerBootState } from "../../../api/server.ts";
import type { AgentInstance, ThreadAttention, TurnSummary } from "../../../api/conversation.ts";
import { readSseFrames } from "../../../client/api.ts";
import { insertAnchor } from "../../../db/primary_mutation.ts";
import { listAnalysisPage } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { lockProjects } from "../../../modules/project/project.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import { streamOf } from "../../../test_support/stream.ts";
import type { RunChatTurnArgs, TurnOutcome } from "../../../modules/harness/turn.ts";
import { conversationThread, FIXTURE_ANALYSIS_ID, reportThread } from "../../../test_support/threads.ts";
import { idleBoot } from "../../../test_support/server.ts";
import type { ServerBoot } from "../../boot.ts";
import { __resetTurnsForTest, findTurn, hasRunningTurn, refuseNewTurns, runningTurnCount, startTurn, whenNoRunningTurns } from "../../turns.ts";
import {
    conversationRoutes,
    credentialRemedy,
    DEFAULT_CONVERSATION_ROUTE_OPTS,
    threadOfNewRun,
    type ConversationRouteOpts,
    type ConversationRuntime,
} from "../conversation.ts";
import { anyOf } from "../../../test_support/matchers.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { present } from "../../../lib/present.ts";

// The routes alone, with no app and no bearer check: `app.test.ts` covers those. No cli test reaches Postgres
// or a model, thus each store and the chat turn are fakes that the options inject. A test that computes on a body
// parses the fields that it reads. A key beyond them stays on the parsed value.

const threadSummary = z.looseObject({
    id: z.string(),
    title: z.string().optional(),
    runningTurnId: z.string().nullable(),
});
const threadList = z.looseObject({ threads: z.array(threadSummary) });
const messageList = z.looseObject({
    messages: z.array(
        z.looseObject({
            parts: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
        }),
    ),
    before: z.string().nullable(),
    cursor: z.string().nullable().optional(),
    perPage: z.number(),
});
const turnSummary = z.looseObject({
    status: z.string(),
    durationMs: z.number().optional(),
    failure: z
        .looseObject({
            message: z.string(),
            detailLines: z.array(z.string()),
            credential: z.json().optional(),
        })
        .optional(),
});
const turnList = z.looseObject({
    turns: z.array(z.looseObject({ turnId: z.string(), status: z.string() })),
    total: z.number(),
});
const askList = z.looseObject({
    asks: z.array(z.looseObject({ id: z.string() })),
    total: z.number(),
});

/** The pool of the booted runtime of a route test. Each fake below ignores it, thus a stand-in that rejects each query is enough. */
const standInPool: Querier = {
    query: () => Promise.reject(new Error("the route must not query the pool")),
};
const standInReads: Querier = { ...standInPool };

type Handle = ConversationRuntime<Querier>;

const A = FIXTURE_ANALYSIS_ID;
/** The answer of a store method that no route calls. */
const UNUSED: DbError = {
    type: "query_failed",
    op: "test.unused",
    cause: "no route calls this method",
};
const T = "thread-conversation";

/** A thread store over rows in memory: the subset of the harness store that the routes call. */
function memoryStore(rows: Thread[], pages: ReadonlyMap<string, ReportPageState> = new Map()): ThreadStore & { listed: unknown[] } {
    const listed: unknown[] = [];
    const live = (id: string): Thread | undefined => rows.find((r) => r.threadId === id && r.deletedAt === null);
    const store: ThreadStore = {
        createThread: () => errAsync(UNUSED),
        setAutoTitle: () => errAsync(UNUSED),
        setModel: () => errAsync(UNUSED),
        getThread: (id) => okAsync(live(id) ?? null),
        updateTitle: (id, title) => {
            const row = live(id);
            if (row === undefined) return okAsync(null);
            const renamed = { ...row, title };
            rows.splice(rows.indexOf(row), 1, renamed);
            return okAsync(renamed);
        },
        listThreads: (input) => {
            listed.push(input);
            const threads = rows.filter((r) => r.analysisId === input.analysisId && r.deletedAt === null);
            const page: ThreadPage = {
                threads: threads.map((thread) => ({
                    ...thread,
                    reportPage: pages.get(thread.threadId) ?? (thread.threadType === "report" ? { state: "none" } : null),
                })),
                total: threads.length,
                page: input.page ?? 0,
                perPage: input.perPage ?? 100,
                hasMore: false,
            };
            return okAsync(page);
        },
        resolveConversationThread: (analysisId, userId) => {
            const existing = rows.find((r) => r.analysisId === analysisId && r.threadType === "conversation" && r.deletedAt === null);
            if (existing !== undefined) return okAsync({ thread: existing, created: false });
            const created = conversationThread({
                threadId: `canon-${analysisId}-${userId}`,
                analysisId,
                title: null,
            });
            rows.push(created);
            return okAsync({ thread: created, created: true });
        },
        listRecentThreads: () => errAsync(UNUSED),
    };
    return Object.assign(store, { listed });
}

/** An ask gateway over a fixed pending set, which records each answer. */
function fakeGateway(pending: PendingAsk[], outcome: AnswerOutcome = "applied"): AskGateway & { answers: { id: string; reply: AskReply }[] } {
    const answers: { id: string; reply: AskReply }[] = [];
    return {
        answers,
        raise: () => Promise.reject(new Error("the routes never raise")),
        expire: () => Promise.reject(new Error("the routes never expire")),
        abort: () => Promise.reject(new Error("the routes never abort")),
        answer: (id, reply) => {
            answers.push({ id, reply });
            return Promise.resolve(outcome);
        },
        pending: () => Promise.resolve(pending),
        pendingByAnalyses: () => Promise.reject(new Error("the routes never list the asks of other analyses")),
        scopeOf: () => Promise.reject(new Error("the routes never read the scope of an ask")),
        workflowOf: () => Promise.reject(new Error("the routes never read the workflow of an ask")),
        sweepExpired: () => Promise.resolve(0),
    };
}

/**
 * A boot whose runtime is ready. The routes read the pool, the chat turns, and the gateway of the runtime, and each
 * fake below ignores the pool. The chat turns answer through the gateway, a read gives `frames`, and `stop` records the
 * turns that the abort route stops through the harness. The route opens a turn through `runTurn`, which each test replaces.
 */
function readyBoot(
    gateway: AskGateway = fakeGateway([]),
    thread: {
        readonly events?: readonly ThreadEvent[];
        readonly background?: readonly BackgroundItem[];
        readonly reads?: (ThreadCursor | undefined)[];
        readonly attention?: { readonly threadId: string; readonly attention: ThreadAttention }[];
        readonly agents?: readonly AgentInstance[];
        /** Each subscription of a thread to a run. Only the run `run-1` is of the analysis. */
    } = {},
    stop: (turnId: string) => Promise<void> = () => Promise.reject(new Error("the route must not stop a turn through the harness")),
): ServerBoot<Handle> {
    const chatTurns: ChatTurns = {
        open: () => Promise.reject(new Error("the routes open a turn through `runTurn`")),
        answer: (id, reply) => gateway.answer(id, reply),
        read: () => streamOf([]),
        readThread: (_threadId, options) => {
            thread.reads?.push(options.after);
            return streamOf(thread.events ?? []);
        },
        backgroundOf: () => Promise.resolve([...(thread.background ?? [])]),
        instancesOf: () => Promise.resolve([...(thread.agents ?? [])]),
        interrupt: (turnId) =>
            Promise.resolve(turnId === "turn-live" ? { kind: "interrupted" } : turnId === "turn-remote" ? { kind: "sent" } : { kind: "no_request" }),
        threadCursor: () =>
            Promise.resolve({
                turnId: "turn-9",
                frameOffset: -1,
                frameIndex: -1,
                shownChars: 0,
                itemSeq: 3,
                callSeq: 2,
                partSeq: 1,
            }),
        attentionOf: () => Promise.resolve(null),
        withdraw: (_threadId, messageId) => Promise.resolve(messageId === "m-new" ? { kind: "withdrawn" } : { kind: "not_new" }),
        stop,
        outcome: () => Promise.resolve(null),
        stopCall: () => Promise.resolve({ kind: "not_found" }),
        readCall: async function* () {},
    };
    const runtime: Handle = {
        pool: standInPool,
        reads: standInReads,
        chatTurns,
        askGateway: gateway,
        work: { attention: () => Promise.resolve(thread.attention ?? []) },
    };
    const state: ServerBootState = {
        version: "0.0.0-test",
        apiVersion: 1,
        startedAt: new Date().toISOString(),
        phase: "ready",
        connection: { provider: "anthropic", mode: "cliproxy", model: "m" },
    };
    return { state: () => state, runtime: () => runtime, start: () => Promise.resolve() };
}

/** One stored user row that opens turn `index`: its display projection replays as one `user` chat message that reads `turn <index>`. */
function turnRow(index: number): StoredMessage[] {
    const message = { role: "user" as const, content: `turn ${index}` };
    return [
        {
            seq: index,
            envelope: { kind: "ai-sdk-model-message", aiSdkMajor: 7, message },
            message,
            displayEnvelope: envelopeDisplayMessages([{ id: `m${index}`, role: "user", parts: [{ type: "text", text: `turn ${index}` }] }]),
        },
    ];
}

/** The text of a replayed one-part chat message. */
function textOf(message: z.infer<typeof messageList>["messages"][number]): string {
    const part = message.parts[0];
    return part?.type === "text" ? (part.text ?? "") : "";
}

/**
 * A thread of `count` turns that answers `loadPage` by the contract of the harness: the newest `limit` turns
 * below the cursor, and the opening `seq` of the oldest turn as the next cursor, or `null` at the start. Each
 * call it receives is in `calls`.
 */
function turnStore(count: number): {
    calls: LoadPageOptions[];
    loadPage: (pool: unknown, threadId: string, options: LoadPageOptions) => ResultAsync<TurnPage, DbError>;
} {
    const calls: LoadPageOptions[] = [];
    const all = Array.from({ length: count }, (_, i) => turnRow(i));
    return {
        calls,
        loadPage: (_pool, _threadId, options) => {
            calls.push(options);
            const upper = options.before ?? count;
            const turns = all.slice(Math.max(0, upper - options.limit), upper);
            const oldest = turns[0]?.[0]?.seq ?? 0;
            return okAsync({ turns, before: oldest > 0 ? oldest : null });
        },
    };
}

type Options = Partial<ConversationRouteOpts<Querier>> & {
    store?: ThreadStore;
    boot?: ServerBoot<Handle>;
};

function routesWith(o: Options = {}): ReturnType<typeof conversationRoutes<Querier>> {
    const store = o.store ?? memoryStore([conversationThread()]);
    return conversationRoutes(o.boot ?? readyBoot(), {
        ...DEFAULT_CONVERSATION_ROUTE_OPTS,
        threads: () => store,
        loadPage: () => okAsync({ turns: [], before: null }),
        activeTurnId: () => okAsync(null),
        liveTurns: () => okAsync([]),
        runTurn: () => Promise.resolve({ kind: "ok", opened: true, finishReason: "stop", fallbackText: "" }),
        connection: () => ({ provider: "anthropic", mode: "direct" }),
        readCredentialVerdict: () => Promise.resolve(err({ type: "no_key" })),
        flushPendingAdds: () => undefined,
        sse: { pingMs: 60_000, headers: {} },
        ...o,
    });
}

function json(method: string, body: unknown): RequestInit {
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/** Each frame of an SSE response, until the stream closes. */
async function framesOf(response: Response): Promise<unknown[]> {
    const frames: unknown[] = [];
    // `sseResponse` always gives a stream body.
    for await (const item of readSseFrames<unknown>(present(response.body), "http://test")) frames.push(item._unsafeUnwrap());
    return frames;
}

/** A gate that a fake turn awaits, and that the test opens. */
function gate(): { wait: Promise<void>; open: () => void } {
    let open: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { wait, open };
}

beforeEach(() => {
    __resetTurnsForTest();
});

afterEach(() => {
    __resetTurnsForTest();
});

describe("the Postgres handle of each conversation route", () => {
    const THREAD = `/${A}/threads/${conversationThread().threadId}`;

    async function handlesOf(path: string, init?: RequestInit): Promise<Set<string>> {
        const taken = new Set<string>();
        const took = <T>(read: string, handle: Querier, answer: T): T => {
            taken.add(`${read}: ${handle === standInReads ? "reads" : "pool"}`);
            return answer;
        };
        const store = memoryStore([conversationThread()]);
        const routes = routesWith({
            boot: readyBoot(fakeGateway([]), {}, () => Promise.resolve()),
            threads: (handle) => ({
                ...store,
                getThread: (id) => took("getThread", handle, store.getThread(id)),
                listThreads: (input) => took("listThreads", handle, store.listThreads(input)),
                resolveConversationThread: (...args) => took("resolveConversationThread", handle, store.resolveConversationThread(...args)),
            }),
            loadPage: (handle) => took("loadPage", handle, okAsync({ turns: [], before: null })),
            activeTurnId: (handle) => took("activeTurnId", handle, okAsync("turn-live")),
            liveTurns: (handle) => took("liveTurns", handle, okAsync([])),
            runTurn: () => Promise.resolve({ kind: "queued", turnId: "turn-live", itemId: "m-1" }),
        });
        const response = await routes.request(path, init);
        expect(response.ok).toBe(true);
        await response.text();
        return taken;
    }

    test.each([
        ["GET", `/${A}/threads`, ["listThreads: reads", "liveTurns: reads"]],
        ["GET", THREAD, ["getThread: reads", "liveTurns: reads"]],
        ["GET", `${THREAD}/messages`, ["getThread: reads", "loadPage: reads"]],
        ["GET", `${THREAD}/turns`, ["liveTurns: reads"]],
        ["GET", `${THREAD}/stream`, ["getThread: reads"]],
        ["GET", `${THREAD}/agents`, ["getThread: reads"]],
        ["GET", `${THREAD}/background`, ["getThread: reads"]],
        ["DELETE", `${THREAD}/inbox/m-new`, ["getThread: reads"]],
        ["POST", `${THREAD}/turns/turn-live/abort`, ["activeTurnId: reads"]],
        ["POST", `${THREAD}/turns/turn-live/interrupt`, ["activeTurnId: reads"]],
    ])("%s %s reads through the handle with the time limit", async (method, path, handles) => {
        expect(await handlesOf(path, { method })).toEqual(new Set(handles));
    });

    test("only the resolve of the conversation thread takes the pool", async () => {
        seedAnalysisRow();
        expect(await handlesOf(`/${A}/conversation`)).toEqual(new Set(["resolveConversationThread: pool", "liveTurns: reads"]));
        expect(await handlesOf(`${THREAD}/chat`, json("POST", { messageId: "m-1", message: "hello" }))).toEqual(
            new Set(["getThread: reads", "resolveConversationThread: pool"]),
        );
    });
});

describe("the thread routes", () => {
    test("GET {A}/threads gives the envelope of thread summaries, and passes the filters to the store", async () => {
        const store = memoryStore([conversationThread({ title: null }), reportThread()]);
        const response = await routesWith({ store }).request(`/${A}/threads?type=conversation&parentThreadId=p1&perPage=5`);
        expect(response.status).toBe(200);
        const list = threadList.parse(await jsonBody(response));
        expect(list).toMatchObject({ total: 2, page: 0, perPage: 5, hasMore: false });
        const [conversation, report] = list.threads;
        // An absent title omits its key, as the Cortex payload does.
        expect(conversation).toEqual({
            id: T,
            resourceId: A,
            threadType: "conversation",
            createdAt: "2026-07-08T00:00:00.000Z",
            updatedAt: "2026-07-08T01:00:00.000Z",
            runningTurnId: null,
            pendingAsks: 0,
            attention: null,
            reportPage: null,
        });
        expect(report).toMatchObject({
            id: "thread-report",
            parentThreadId: T,
            parentSeq: 2,
        });
        expect(store.listed).toEqual([
            {
                analysisId: A,
                page: 0,
                perPage: 5,
                type: "conversation",
                parentThreadId: "p1",
            },
        ]);
    });

    test("GET {A}/threads gives the page state of each report, and a conversation gives null", async () => {
        const pages = new Map<string, ReportPageState>([
            ["report-none", { state: "none" }],
            ["report-draft", { state: "draft", rendered: false }],
            ["report-rendered", { state: "draft", rendered: true }],
            ["report-recorded", { state: "recorded", versionId: "v-1", recordedAt: new Date("2026-12-09T10:00:00.000Z") }],
        ]);
        const store = memoryStore(
            [
                conversationThread(),
                reportThread({ threadId: "report-none" }),
                reportThread({ threadId: "report-draft" }),
                reportThread({ threadId: "report-rendered" }),
                reportThread({ threadId: "report-recorded" }),
            ],
            pages,
        );

        const response = await routesWith({ store }).request(`/${A}/threads`);

        expect(response.status).toBe(200);
        const list = threadList.parse(await jsonBody(response));
        expect(list.threads.map((thread) => [thread.id, thread.reportPage])).toEqual([
            [T, null],
            ["report-none", { state: "none" }],
            ["report-draft", { state: "draft", rendered: false }],
            ["report-rendered", { state: "draft", rendered: true }],
            ["report-recorded", { state: "recorded", versionId: "v-1", recordedAt: "2026-12-09T10:00:00.000Z" }],
        ]);
    });

    test("GET {T} gives no page state", async () => {
        const response = await routesWith({ store: memoryStore([reportThread()], new Map([["thread-report", { state: "draft", rendered: true }]])) }).request(
            `/${A}/threads/thread-report`,
        );

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).not.toHaveProperty("reportPage");
    });

    test("a thread that waits for the person carries its attention", async () => {
        const attention: ThreadAttention = {
            reason: "results",
            since: "2026-11-30T10:00:00.000Z",
            what: "execute_command ended",
        };
        const routes = routesWith({
            boot: readyBoot(fakeGateway([]), { attention: [{ threadId: T, attention }] }),
        });
        const list = threadList.parse(await jsonBody(routes.request(`/${A}/threads`)));
        expect(list.threads.find((thread) => thread.id === T)).toMatchObject({ attention });
        expect(await jsonBody(routes.request(`/${A}/threads/${T}`))).toMatchObject({ attention });
    });

    test("GET {T}/messages gives the cursor of the stream on the newest page alone", async () => {
        const routes = routesWith({ loadPage: turnStore(30).loadPage });
        const newest = messageList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/messages`)));
        expect(decodeThreadCursor(present(newest.cursor))).toMatchObject({
            turnId: "turn-9",
            itemSeq: 3,
        });
        const older = messageList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/messages?before=${present(newest.before)}`)));
        expect(older.cursor).toBeNull();
    });

    test("GET {A}/threads refuses a type outside the closed set with 400 `validation_error`", async () => {
        const response = await routesWith().request(`/${A}/threads?type=draft`);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
            error: "validation_error",
            details: { fieldErrors: { type: anyOf(Array) } },
        });
    });

    test("GET {T} gives the live thread, and 404 for a thread of a different analysis or with no row", async () => {
        const routes = routesWith();
        expect(threadSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}`))).title).toBe("Cohort survival questions");
        for (const path of [`/other/threads/${T}`, `/${A}/threads/missing`]) {
            const response = await routes.request(path);
            expect(response.status).toBe(404);
            expect(await response.json()).toEqual({
                error: "not_found",
                message: "Thread not found.",
            });
        }
    });

    test("GET {A}/conversation returns the existing canonical conversation or creates one once with one provenance event", async () => {
        const existingEvents: unknown[] = [];
        const existing = routesWith({ emitSessionEvent: (event) => existingEvents.push(event) });
        const first = threadSummary.parse(await jsonBody(existing.request(`/${A}/conversation`)));
        expect(first.id).toBe(T);
        expect(existingEvents).toEqual([]);

        const createdEvents: unknown[] = [];
        const emptyStore = memoryStore([]);
        const fresh = routesWith({ store: emptyStore, emitSessionEvent: (event) => createdEvents.push(event) });
        const [r1, r2] = await Promise.all([fresh.request(`/${A}/conversation`), fresh.request(`/${A}/conversation`)]);
        const created = threadSummary.parse(await jsonBody(r1));
        const again = threadSummary.parse(await jsonBody(r2));
        expect(created.id).toBe(`canon-${A}-local`);
        expect(again.id).toBe(created.id);
        expect(createdEvents).toEqual([{ type: "create-session", analysisId: A, threadId: created.id, sessionKind: "conversation" }]);

        const failed = routesWith({
            store: { ...memoryStore([]), resolveConversationThread: () => errAsync(UNUSED) },
            emitSessionEvent: (event) => createdEvents.push(event),
        });
        expect((await failed.request(`/${A}/conversation`)).status).toBe(500);
        expect(createdEvents).toHaveLength(1);
    });

    test("a chat records the start of the conversation that its resolve makes", async () => {
        seedAnalysisRow();
        const events: unknown[] = [];
        const store = memoryStore([]);
        const thread = conversationThread({ threadId: `canon-${A}-local` });
        const routes = routesWith({
            store: { ...store, getThread: () => okAsync(thread) },
            runTurn: () => Promise.resolve({ kind: "queued", turnId: "turn-live", itemId: "m-1" }),
            emitSessionEvent: (event) => events.push(event),
        });

        const response = await routes.request(`/${A}/threads/${thread.threadId}/chat`, json("POST", { messageId: "m-1", message: "hello" }));

        expect(response.ok).toBe(true);
        expect(events).toEqual([{ type: "create-session", analysisId: A, threadId: thread.threadId, sessionKind: "conversation" }]);
    });

    test("GET {A}/conversation still resolves the canonical thread if auxiliary ask lookup fails", async () => {
        const brokenGateway: AskGateway = {
            ...fakeGateway([]),
            pending: () => Promise.reject(new Error("ask store temporarily unavailable")),
        };
        const routes = routesWith({ boot: readyBoot(brokenGateway) });
        const summary = threadSummary.parse(await jsonBody(routes.request(`/${A}/conversation`)));
        expect(summary.id).toBe(T);
        expect(summary.pendingAsks).toBe(0);
    });

    test("removed session mutation routes return 404", async () => {
        const routes = routesWith();
        expect((await routes.request(`/${A}/threads/${T}`, json("PATCH", { title: "New" }))).status).toBe(404);
        expect((await routes.request(`/${A}/threads/${T}`, { method: "DELETE" })).status).toBe(404);
        expect((await routes.request(`/${A}/threads/${T}/restore`, { method: "POST" })).status).toBe(404);
        expect((await routes.request(`/${A}/threads/${T}/purge`, json("POST", { files: "keep" }))).status).toBe(404);
    });

    describe("the turn and ask fields of a thread", () => {
        const openAsk = (id: string, threadId: string | null): PendingAsk => ({
            id,
            analysisId: A,
            userId: "local",
            threadId,
            runId: null,
            stepId: null,
            title: "Run a command",
            command: "ls",
            detail: null,
            createdAt: "2026-10-02T10:00:00.000Z",
        });
        const ledgerDown = (): AskGateway => ({
            ...fakeGateway([]),
            pending: () => Promise.reject(new Error("ledger down")),
        });

        test("a thread with a running turn and open asks carries the turn id and the count, and an idle thread carries none", async () => {
            startTurn({ turnId: "turn-old", threadId: T, analysisId: A }, new Date("2026-10-02T10:00:00.000Z"), new AbortController());
            startTurn({ turnId: "turn-new", threadId: T, analysisId: A }, new Date("2026-10-02T10:05:00.000Z"), new AbortController());
            const store = memoryStore([conversationThread(), conversationThread({ threadId: "thread-idle" })]);
            const asks = [openAsk("k1", T), openAsk("k2", T), openAsk("k3", "thread-idle-other"), openAsk("k4", null)];
            const routes = routesWith({ store, boot: readyBoot(fakeGateway(asks)) });

            const list = threadList.parse(await jsonBody(routes.request(`/${A}/threads`)));
            const byId = new Map(list.threads.map((thread) => [thread.id, thread]));
            expect(byId.get(T)).toMatchObject({ runningTurnId: "turn-new", pendingAsks: 2 });
            expect(byId.get("thread-idle")).toMatchObject({ runningTurnId: null, pendingAsks: 0 });

            const single = threadSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}`)));
            expect(single).toMatchObject({ runningTurnId: "turn-new", pendingAsks: 2 });
        });

        test("a thread whose turn a recovery runs carries that turn, and the registry turn of a thread wins", async () => {
            startTurn({ turnId: "turn-registry", threadId: "thread-both", analysisId: A }, new Date("2026-10-02T10:00:00.000Z"), new AbortController());
            const store = memoryStore([conversationThread(), conversationThread({ threadId: "thread-both" }), conversationThread({ threadId: "thread-idle" })]);
            const reads: string[][] = [];
            const routes = routesWith({
                store,
                liveTurns: (_pool, threadIds) => {
                    reads.push([...threadIds]);
                    return okAsync(
                        [
                            {
                                turnId: "turn-recovered",
                                threadId: T,
                                analysisId: A,
                                startedAt: "2026-10-02T09:00:00.000Z",
                            },
                            {
                                turnId: "turn-registry",
                                threadId: "thread-both",
                                analysisId: A,
                                startedAt: "2026-10-02T09:00:00.000Z",
                            },
                        ].filter((turn) => threadIds.includes(turn.threadId)),
                    );
                },
            });

            const list = threadList.parse(await jsonBody(routes.request(`/${A}/threads`)));
            const byId = new Map(list.threads.map((thread) => [thread.id, thread.runningTurnId]));
            expect(byId).toEqual(
                new Map([
                    [T, "turn-recovered"],
                    ["thread-both", "turn-registry"],
                    ["thread-idle", null],
                ]),
            );
            expect(reads).toEqual([[T, "thread-both", "thread-idle"]]);

            const single = threadSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}`)));
            expect(single.runningTurnId).toBe("turn-recovered");
            const canonical = threadSummary.parse(await jsonBody(routes.request(`/${A}/conversation`)));
            expect(canonical.runningTurnId).toBe("turn-recovered");
        });

        test("a failed read of the live turns gives 500 `internal_error`", async () => {
            const store = memoryStore([conversationThread()]);
            const routes = routesWith({
                store,
                liveTurns: () => errAsync(new Error("workflow table down")),
            });

            for (const response of [await routes.request(`/${A}/threads`), await routes.request(`/${A}/threads/${T}`)]) {
                expect(response.status).toBe(500);
                expect(await response.json()).toMatchObject({ error: "internal_error" });
            }
        });

        test("the list reads the asks one time, whatever the count of threads", async () => {
            const rows = Array.from({ length: 20 }, (_, i) => conversationThread({ threadId: `thread-${i}` }));
            let reads = 0;
            const gateway: AskGateway = {
                ...fakeGateway([]),
                pending: () => {
                    reads += 1;
                    return Promise.resolve([]);
                },
            };

            const response = await routesWith({
                store: memoryStore(rows),
                boot: readyBoot(gateway),
            }).request(`/${A}/threads`);

            expect(threadList.parse(await jsonBody(response)).threads).toHaveLength(20);
            expect(reads).toBe(1);
        });

        test("a rejected ask read gives 500 on each thread-list and thread-read route", async () => {
            const store = memoryStore([conversationThread()]);
            const routes = routesWith({ store, boot: readyBoot(ledgerDown()) });

            for (const response of [await routes.request(`/${A}/threads`), await routes.request(`/${A}/threads/${T}`)]) {
                expect(response.status).toBe(500);
                expect(await response.json()).toMatchObject({ error: "internal_error" });
            }
        });
    });

    test("a new run reports to the current conversation or to a report, and never to an older conversation", async () => {
        const store = memoryStore([
            conversationThread({ threadId: "current" }),
            conversationThread({ threadId: "older" }),
            conversationThread({ threadId: "report", threadType: "report" }),
            conversationThread({ threadId: "foreign", analysisId: "another" }),
        ]);
        const target = async (threadId?: string): Promise<string | null> => awaitOk(threadOfNewRun(store, A, threadId));

        expect(await target()).toBe("current");
        expect(await target("current")).toBe("current");
        expect(await target("report")).toBe("report");
        expect(await target("older")).toBeNull();
        expect(await target("foreign")).toBeNull();
        expect(await target("absent")).toBeNull();
    });

    test("GET {T}/messages gives the newest turns, in chat order, with a cursor for the next older page", async () => {
        const thread = turnStore(30);
        const response = await routesWith({ loadPage: thread.loadPage }).request(`/${A}/threads/${T}/messages`);
        expect(response.status).toBe(200);
        const list = messageList.parse(await jsonBody(response));
        expect(list.messages.map(textOf)).toEqual(Array.from({ length: 20 }, (_, i) => `turn ${i + 10}`));
        expect(list).toMatchObject({
            total: 20,
            page: 0,
            perPage: 20,
            hasMore: true,
            before: "10",
        });
    });

    test("GET {T}/messages with the cursor of a page gives the turns before it, and the last page has a null cursor", async () => {
        const thread = turnStore(30);
        const routes = routesWith({ loadPage: thread.loadPage });
        const first = messageList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/messages`)));
        const last = messageList.parse(
            await jsonBody(routes.request(`/${A}/threads/${T}/messages?before=${present(first.before, "the cursor of the first page")}`)),
        );
        expect(last.messages.map(textOf)).toEqual(Array.from({ length: 10 }, (_, i) => `turn ${i}`));
        expect(last).toMatchObject({
            total: 10,
            page: 0,
            perPage: 20,
            hasMore: false,
            before: null,
        });
    });

    test("GET {T}/messages gives a short thread in one page", async () => {
        const list = messageList.parse(await jsonBody(routesWith({ loadPage: turnStore(3).loadPage }).request(`/${A}/threads/${T}/messages`)));
        expect(list.messages.map(textOf)).toEqual(["turn 0", "turn 1", "turn 2"]);
        expect(list).toMatchObject({ total: 3, hasMore: false, before: null });
    });

    test("GET {T}/messages gives a page of no turns for a thread that holds none", async () => {
        const list = messageList.parse(await jsonBody(routesWith().request(`/${A}/threads/${T}/messages`)));
        expect(list).toMatchObject({
            messages: [],
            total: 0,
            page: 0,
            perPage: 20,
            hasMore: false,
            before: null,
        });
    });

    test("GET {T}/messages gives the store a limit of 20 by default, caps it at 100, and falls back to 20 for a bad value", async () => {
        const thread = turnStore(500);
        const routes = routesWith({ loadPage: thread.loadPage });
        const perPageOf = async (query: string): Promise<number> =>
            messageList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/messages${query}`))).perPage;
        expect(await perPageOf("")).toBe(20);
        expect(await perPageOf("?limit=500")).toBe(100);
        expect(await perPageOf("?limit=abc")).toBe(20);
        expect(await perPageOf("?limit=0")).toBe(20);
        expect(await perPageOf("?limit=7")).toBe(7);
        expect(thread.calls.map((call) => call.limit)).toEqual([20, 100, 20, 20, 7]);
    });

    test("GET {T}/messages reads the turns of the page only: the store gets the cursor as a number, and no cursor as no key", async () => {
        const thread = turnStore(500);
        const routes = routesWith({ loadPage: thread.loadPage });
        await routes.request(`/${A}/threads/${T}/messages?limit=20`);
        await routes.request(`/${A}/threads/${T}/messages?limit=20&before=480`);
        await routes.request(`/${A}/threads/${T}/messages?before=0`);
        expect(thread.calls).toEqual([{ limit: 20 }, { limit: 20, before: 480 }, { limit: 20, before: 0 }]);
        expect(thread.calls.every((call) => !("before" in call) || typeof call.before === "number")).toBe(true);
    });

    test("GET {T}/messages refuses a cursor that is not a decimal safe integer with 400 `validation_error`, and reads no turn", async () => {
        const thread = turnStore(30);
        const routes = routesWith({ loadPage: thread.loadPage });
        for (const bad of ["abc", "", "-1", "1.5", "1e3", "0x10", "9007199254740993"]) {
            const response = await routes.request(`/${A}/threads/${T}/messages?before=${bad}`);
            expect({ bad, status: response.status }).toEqual({ bad, status: 400 });
            const body = await jsonBody(response);
            expect(body).toHaveProperty("error", "validation_error");
            expect(body).toHaveProperty(["details", "fieldErrors", "before"]);
        }
        expect(thread.calls).toEqual([]);
    });

    test("GET {T}/messages gives 404 `not_found` for a thread with no row, and reads no turn", async () => {
        const thread = turnStore(30);
        const routes = routesWith({ loadPage: thread.loadPage });
        const response = await routes.request(`/${A}/threads/missing/messages`);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found" });
        expect((await routes.request(`/other/threads/${T}/messages`)).status).toBe(404);
        expect(thread.calls).toEqual([]);
    });

    test("GET {T}/messages gives 500 `internal_error` when the read fails", async () => {
        const failed: DbError = { type: "query_failed", op: "test", cause: new Error("db down") };
        const routes = routesWith({ loadPage: () => errAsync(failed) });
        const response = await routes.request(`/${A}/threads/${T}/messages`);
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });

    test("a thread route gives 503 `unavailable` until the runtime is ready", async () => {
        const response = await routesWith({ boot: idleBoot() }).request(`/${A}/threads`);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
            error: "unavailable",
            details: { phase: "starting" },
        });
    });
});

/** The row of the analysis `A` in project `p1`, which a send reads to take the lock of the project of the analysis. */
function seedAnalysisRow(): void {
    freshDb();
    insertAnchor({ id: "anchor-1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/a", markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: A, createdAt: 1, updatedAt: 1, name: asStr256("a"), slug: "a", anchorId: "anchor-1", projectId: "p1" });
}

/** Send `message` to the thread `T` with the id `messageId`. */
function sendTo(routes: ReturnType<typeof routesWith>, message = "hi", messageId = "m-1"): Promise<Response> {
    return Promise.resolve(routes.request(`/${A}/threads/${T}/chat`, json("POST", { messageId, message })));
}

/** The 202 body of a send. */
const sent = z.object({
    messageId: z.string(),
    turnId: z.string(),
    disposition: z.enum(["started", "queued"]),
});

/** A turn that opens as `turn-1` and fails because the model endpoint refused the credential. */
function failsOnCredential(args: Parameters<ConversationRouteOpts<Querier>["runTurn"]>[0]): ReturnType<ConversationRouteOpts<Querier>["runTurn"]> {
    args.onOpened?.("turn-1");
    return Promise.resolve({ kind: "failed", opened: true, reason: "The model endpoint refused the credential.", code: "credential" });
}

describe("POST {T}/chat", () => {
    beforeEach(seedAnalysisRow);

    test("the lock of the project of the analysis holds until the turn opens, thus a move waits for the open", async () => {
        const called = gate();
        const open = gate();
        const events: string[] = [];
        const routes = routesWith({
            runTurn: async (args) => {
                called.open();
                await open.wait;
                events.push("opened");
                args.onOpened?.("turn-1");
                return { kind: "ok", opened: true, finishReason: "stop", fallbackText: "" };
            },
        });

        const response = sendTo(routes);
        await called.wait;
        const moving = lockProjects(["p1"]).then((release) => {
            events.push("locked");
            return release;
        });
        // A free lock resolves in microtasks, thus a turn of the event loop shows that the send still holds it.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(events).toEqual([]);

        open.open();
        expect((await response).status).toBe(202);
        (await moving)();
        expect(events).toEqual(["opened", "locked"]);
    });

    test("404 `not_found` for an analysis with no row, and no turn starts", async () => {
        freshDb();
        let turns = 0;
        const routes = routesWith({
            runTurn: () => {
                turns += 1;
                return Promise.resolve({ kind: "ok", opened: true, finishReason: "stop", fallbackText: "" });
            },
        });

        const response = await sendTo(routes);

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found", message: "Analysis not found." });
        expect(turns).toBe(0);
        expect(hasRunningTurn(A)).toBe(false);
    });

    test("a synchronous failure while opening a turn releases the project lock and the opening hold", async () => {
        let calls = 0;
        const routes = routesWith({
            runTurn: () => {
                calls += 1;
                if (calls === 1) throw new Error("boom before turn promise");
                return Promise.resolve({ kind: "queued", turnId: "turn-2", itemId: "m-2" });
            },
        });

        const first = await sendTo(routes);
        expect(first.status).toBe(500);
        expect(runningTurnCount()).toBe(0);
        await whenNoRunningTurns();

        const releaseProject = await Promise.race([lockProjects(["p1"]), Promise.sleep(500).then(() => null)]);
        expect(releaseProject).not.toBeNull();
        releaseProject?.();

        const second = await sendTo(routes);
        expect(second.status).toBe(202);
        expect(calls).toBe(2);
    });
    test("a server that stops refuses a new turn with 503 `draining`, and starts no turn", async () => {
        let turns = 0;
        const routes = routesWith({
            runTurn: () => {
                turns++;
                return Promise.resolve({
                    kind: "ok",
                    opened: true,
                    finishReason: "stop",
                    fallbackText: "",
                });
            },
        });
        refuseNewTurns();
        const response = await sendTo(routes);
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: "draining" });
        expect(turns).toBe(0);
        expect(hasRunningTurn(A)).toBe(false);
    });

    test("answers 202 `started` with the message id and the turn id, and records the summary at the end of the turn", async () => {
        const finished = gate();
        let flushed = 0;
        const routes = routesWith({
            flushPendingAdds: () => {
                flushed++;
                finished.open();
            },
            runTurn: (args) =>
                Promise.try(() => {
                    args.onOpened?.("turn-1");
                    return {
                        kind: "ok",
                        opened: true,
                        finishReason: "stop",
                        fallbackText: "Hello",
                        turnUsage: { inputTokens: 10, outputTokens: 2 },
                    };
                }),
        });
        const response = await sendTo(routes, "hi", "m-7");
        expect(response.status).toBe(202);
        expect(sent.parse(await response.json())).toEqual({
            messageId: "m-7",
            turnId: "turn-1",
            disposition: "started",
        });

        await finished.wait;
        const summary = turnSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns/turn-1`)));
        expect(summary).toMatchObject({
            turnId: "turn-1",
            threadId: T,
            analysisId: A,
            status: "done",
            opened: true,
            fallbackText: "Hello",
        });
        expect(summary.durationMs).toBeGreaterThanOrEqual(0);
        expect(flushed).toBe(1);
        expect(hasRunningTurn(A)).toBe(false);
    });

    test("answers 202 `queued` with the turn that runs, and the registry holds no turn of its own", async () => {
        const routes = routesWith({
            runTurn: () => Promise.resolve({ kind: "queued", turnId: "turn-running", itemId: "m-2" }),
        });
        const response = await sendTo(routes, "and also this", "m-2");

        expect(response.status).toBe(202);
        expect(sent.parse(await response.json())).toEqual({
            messageId: "m-2",
            turnId: "turn-running",
            disposition: "queued",
        });
        expect(hasRunningTurn(A)).toBe(false);
    });

    test("a send again with the same message id gives the answer of the first send", async () => {
        // The harness gives the result of the first open for the same message id, and the route passes it through.
        const routes = routesWith({
            runTurn: (args) =>
                Promise.try(() => {
                    args.onOpened?.(`turn-of-${args.messageId}`);
                    return { kind: "ok", opened: true, finishReason: "stop", fallbackText: "" };
                }),
        });
        const first = sent.parse(await (await sendTo(routes, "hi", "m-5")).json());
        const again = sent.parse(await (await sendTo(routes, "hi", "m-5")).json());
        expect(again).toEqual(first);
    });

    test("the summary of a turn holds the usage and the store fault only when the turn reported them", async () => {
        const turnUsage = { inputTokens: 10, outputTokens: 2 };
        const outcomes: TurnOutcome[] = [
            {
                kind: "ok",
                opened: true,
                finishReason: "stop",
                fallbackText: "Hello",
                storeFailed: false,
            },
            {
                kind: "ok",
                opened: true,
                finishReason: "stop",
                fallbackText: "Hello",
                turnUsage,
                storeFailed: true,
            },
        ];
        let finished = gate();
        const routes = routesWith({
            flushPendingAdds: () => finished.open(),
            runTurn: (args) => {
                args.onOpened?.(crypto.randomUUID());
                return Promise.resolve(outcomes.shift() ?? { kind: "failed", opened: true, reason: "no outcome left" });
            },
        });
        const summaries: (TurnSummary | null)[] = [];
        for (let turn = 0; turn < 2; turn++) {
            const { turnId } = sent.parse(await (await sendTo(routes, "hi", `m-${turn}`)).json());
            await finished.wait;
            finished = gate();
            summaries.push(findTurn(turnId));
        }

        const [bare, spent] = summaries;
        expect(bare).not.toBeNull();
        expect(Object.hasOwn(bare ?? {}, "turnUsage")).toBe(false);
        expect(Object.hasOwn(bare ?? {}, "storeFailed")).toBe(false);
        expect(spent).not.toBeNull();
        expect(spent?.turnUsage).toEqual(turnUsage);
        expect(spent?.storeFailed).toBe(true);
    });

    test("gives the turn the chat turns of the runtime, the session of the thread, and the message id", async () => {
        const seen: RunChatTurnArgs[] = [];
        const boot = readyBoot();
        const routes = routesWith({
            boot,
            runTurn: (args) => {
                seen.push(args);
                args.onOpened?.(crypto.randomUUID());
                return Promise.resolve({
                    kind: "ok",
                    opened: true,
                    finishReason: "stop",
                    fallbackText: "",
                });
            },
        });
        expect((await sendTo(routes, "hello", "m-9")).status).toBe(202);
        // The chat turns of the runtime carry its recorder and its gateway. Without them, the calls of the
        // conversation agent never reach the ledger, and its asks never reach the surface.
        const args = seen[0];
        expect(args?.chatTurns).toBe(present(boot.runtime()).chatTurns);
        expect(args?.session.scope).toEqual({ kind: "analysis", analysisId: A, projectId: "p1", threadId: T });
        expect(args).toMatchObject({
            analysisId: A,
            threadId: T,
            messageId: "m-9",
            userInput: "hello",
        });
    });

    test("a refusal before the turn opens is JSON: 404 for a thread of a different analysis, and the registry forgets the turn", async () => {
        const routes = routesWith({ runTurn: () => Promise.resolve({ kind: "thread_gone" }) });
        const response = await sendTo(routes);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found", message: "Thread not found." });
        expect(turnList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns`))).turns).toEqual([]);
    });

    test("500 `internal_error` for a thread type with no agent, and for a turn that could not prepare", async () => {
        const unresolved = await sendTo(
            routesWith({
                runTurn: () => Promise.resolve({ kind: "agent_unresolved", threadType: "report" }),
            }),
        );
        expect(unresolved.status).toBe(500);
        expect(await unresolved.json()).toEqual({
            error: "internal_error",
            message: 'No agent is registered for "report" threads in this build.',
        });

        const prepare = await sendTo(
            routesWith({
                runTurn: () => Promise.resolve({ kind: "prepare_failed", cause: new Error("pg down") }),
            }),
        );
        expect(prepare.status).toBe(500);
        expect(await prepare.json()).toEqual({
            error: "internal_error",
            message: "The server failed to handle the request.",
        });
    });

    test("400 `validation_error` for an empty message and for a body with no message id", async () => {
        const empty = await sendTo(routesWith(), "");
        expect(empty.status).toBe(400);
        expect(await empty.json()).toMatchObject({ error: "validation_error" });

        const anonymous = await routesWith().request(`/${A}/threads/${T}/chat`, json("POST", { message: "hi" }));
        expect(anonymous.status).toBe(400);
    });

    test("gives the turn the references of the message", async () => {
        const seen: RunChatTurnArgs[] = [];
        const routes = routesWith({
            runTurn: (args) => {
                seen.push(args);
                return Promise.resolve({ kind: "queued", turnId: "turn-running", itemId: "m-1" });
            },
        });
        const references = [
            { kind: "quote", reportId: "r-1", blockId: "c1", text: "TP53 rises" },
            { kind: "file", path: "runs/r1/s1/output/de.csv" },
        ] as const;
        const response = await routes.request(`/${A}/threads/${T}/chat`, json("POST", { messageId: "m-1", message: "why?", references }));
        expect(response.status).toBe(202);
        expect(seen[0]?.references).toEqual(references);
    });

    test("gives the turn the comparison and the chosen roles of a Kaplan–Meier chart", async () => {
        const seen: RunChatTurnArgs[] = [];
        const routes = routesWith({
            runTurn: (args) => {
                seen.push(args);
                return Promise.resolve({ kind: "queued", turnId: "turn-running", itemId: "m-1" });
            },
        });
        const chart = { type: "km", x: "days", event: "status", eventIs: ["observed"], subject: "patient" };
        const chosen = [{ role: "group", column: null, by: "person" }];
        const compare = {
            view: { kind: "table", source: { path: "/a1/control.csv" } },
            linked: true,
            columns: [{ view: "days", beside: "duration" }],
        };
        const reference = {
            kind: "view",
            version: 1,
            showsBeside: true,
            active: { tab: "compare", view: { kind: "table", source: { path: "/a1/cohort.csv" }, chart, chosen }, compare },
            screen: { theme: "dark", width: 900, height: 600 },
        };
        const response = await routes.request(
            `/${A}/threads/${T}/chat`,
            json("POST", { messageId: "m-1", message: "Compare the curves.", references: [reference] }),
        );
        expect(response.status).toBe(202);
        expect(seen[0]?.references).toMatchObject([reference]);
    });

    test("a reference of an unknown kind and a view that the contract cannot read do not refuse the message", async () => {
        const seen: RunChatTurnArgs[] = [];
        const routes = routesWith({
            runTurn: (args) => {
                seen.push(args);
                return Promise.resolve({ kind: "queued", turnId: "turn-running", itemId: "m-1" });
            },
        });
        const run = { kind: "run", runId: "r1" } as const;
        const screen = { theme: "dark", width: 900, height: 600 } as const;
        const references = [{ kind: "page", path: "x" }, { kind: "view", version: 99, screen, active: { tab: "t" } }, run];
        const response = await routes.request(`/${A}/threads/${T}/chat`, json("POST", { messageId: "m-1", message: "why?", references }));
        expect(response.status).toBe(202);
        expect(seen[0]?.references).toEqual([{ kind: "view", version: 1, screen, cut: ["the open tab: this server cannot read its view"] }, run]);
    });

    test("400 `validation_error` for a reference that the contract refuses, and no turn starts", async () => {
        let turns = 0;
        const routes = routesWith({
            runTurn: () => {
                turns += 1;
                return Promise.resolve({ kind: "queued", turnId: "turn-running", itemId: "m-1" });
            },
        });
        for (const references of [[{ kind: "quote", reportId: "r-1", blockId: "c1", text: " " }], [{ path: "x" }], "r-1"]) {
            const response = await routes.request(`/${A}/threads/${T}/chat`, json("POST", { messageId: "m-1", message: "why?", references }));
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ error: "validation_error", details: { fieldErrors: { references: [expect.any(String)] } } });
        }
        expect(turns).toBe(0);
    });

    test("400 `validation_error` with the reason for a reference that the harness refuses", async () => {
        const reason = "reference [0].path must not contain credentials or secret tokens";
        const response = await sendTo(routesWith({ runTurn: () => Promise.resolve({ kind: "invalid_references", reason }) }));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "validation_error", message: `A reference of the message is not correct: ${reason}.` });
    });

    test("the summary of a failed turn carries the remedy and the detail lines", async () => {
        const finished = gate();
        const routes = routesWith({
            flushPendingAdds: () => finished.open(),
            runTurn: failsOnCredential,
        });
        await sendTo(routes);
        await finished.wait;
        // A detached server holds the port, thus `inflexa server start` cannot start a second one: the remedy stops the
        // server, and the next command starts one that reads the key again.
        const message =
            "The anthropic endpoint rejected your API key — check INFLEXA_MODEL_API_KEY, then run `inflexa server stop`. The next `inflexa` command starts the server with the new key.";
        const summary = turnSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns/turn-1`)));
        expect(summary.status).toBe("failed");
        expect(summary.failure).toMatchObject({
            message,
            auth: { provider: "anthropic", envVar: "INFLEXA_MODEL_API_KEY" },
        });
        expect(summary.failure?.detailLines.length).toBeGreaterThan(0);
    });

    test("a refused `cliproxy` login names `inflexa up`, the command that signs in, and not `inflexa server start`", async () => {
        const finished = gate();
        const routes = routesWith({
            connection: () => ({ provider: "anthropic", mode: "cliproxy" }),
            flushPendingAdds: () => finished.open(),
            runTurn: failsOnCredential,
        });
        await sendTo(routes);
        await finished.wait;
        const text = turnSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns/turn-1`))).failure?.message ?? "";
        expect(text).toContain("run `inflexa up` in a terminal to sign in again");
        expect(text).not.toContain("inflexa server start");
    });

    test("a failed `cliproxy` turn names a rate limit that the proxy reports", async () => {
        const finished = gate();
        const routes = routesWith({
            connection: () => ({ provider: "anthropic", mode: "cliproxy" }),
            readCredentialVerdict: () => Promise.resolve(ok({ kind: "rate_limited", retryAt: new Date("2026-10-02T12:00:00.000Z") })),
            flushPendingAdds: () => finished.open(),
            runTurn: (args) => {
                args.onOpened?.("turn-1");
                return Promise.resolve({
                    kind: "failed",
                    opened: true,
                    reason: "The model request failed.",
                    code: "outage",
                });
            },
        });
        await sendTo(routes);
        await finished.wait;
        const summary = turnSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns/turn-1`)));
        expect(summary.failure?.credential).toEqual({
            kind: "rate_limited",
            retryAt: "2026-10-02T12:00:00.000Z",
        });
        expect(summary.failure?.message).toStartWith("anthropic is rate-limiting this account");
    });
});

describe("POST {T}/turns/:turnId/interrupt", () => {
    test("interrupts the turn that holds the thread, and a turn that does not hold it gives `not_found` as an outcome", async () => {
        const routes = routesWith({ activeTurnId: () => okAsync("turn-live") });
        const response = await routes.request(`/${A}/threads/${T}/turns/turn-live/interrupt`, {
            method: "POST",
        });
        expect(await response.json()).toEqual({ turnId: "turn-live", outcome: "interrupted" });
        const ended = await routes.request(`/${A}/threads/${T}/turns/turn-ended/interrupt`, {
            method: "POST",
        });
        expect(ended.status).toBe(200);
        expect(await ended.json()).toEqual({ turnId: "turn-ended", outcome: "not_found" });
    });

    test("a turn of a different process gives 202 `sent`", async () => {
        const routes = routesWith({ activeTurnId: () => okAsync("turn-remote") });
        const response = await routes.request(`/${A}/threads/${T}/turns/turn-remote/interrupt`, {
            method: "POST",
        });
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ turnId: "turn-remote", outcome: "sent" });
    });

    test("a turn with no model request gives `no_request`", async () => {
        const routes = routesWith({ activeTurnId: () => okAsync("turn-tools") });
        const response = await routes.request(`/${A}/threads/${T}/turns/turn-tools/interrupt`, {
            method: "POST",
        });
        expect(await response.json()).toEqual({ turnId: "turn-tools", outcome: "no_request" });
    });
});

describe("POST {T}/chat to an agent instance", () => {
    test("409 `agent_thread` and no turn for the thread of an agent instance", async () => {
        const planner = conversationThread({
            threadId: "planner-1",
            threadType: "planner",
            parentThreadId: T,
            parentSeq: 4,
        });
        let opened = 0;
        const routes = routesWith({
            store: memoryStore([conversationThread(), planner]),
            runTurn: () => {
                opened += 1;
                return Promise.resolve({ kind: "agent_unresolved", threadType: "planner" });
            },
        });
        const response = await routes.request(`/${A}/threads/planner-1/chat`, json("POST", { messageId: "m1", message: "hello" }));
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: "agent_thread" });
        expect(opened).toBe(0);
    });

    test("404 for an unknown thread id on POST {T}/chat (clients cannot mint new threads)", async () => {
        const response = await routesWith().request(`/${A}/threads/unknown-thread/chat`, json("POST", { messageId: "m1", message: "hello" }));
        expect(response.status).toBe(404);
    });
});

describe("POST {T}/chat with a message id in use", () => {
    beforeEach(seedAnalysisRow);

    test("409 `conflict` when the id names a different message", async () => {
        const response = await sendTo(routesWith({ runTurn: () => Promise.resolve({ kind: "message_id_in_use" }) }));
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: "conflict" });
    });
});

/** The cursor after the event `n` of one turn. */
function cursorAt(n: number): ThreadCursor {
    return {
        turnId: "turn-1",
        frameOffset: 0,
        frameIndex: n,
        shownChars: 0,
        itemSeq: 0,
        callSeq: 0,
        partSeq: 0,
    };
}

/** The raw SSE text of a response, until the stream closes. */
async function sseText(response: Response): Promise<string> {
    return new Response(response.body).text();
}

describe("GET {T}/stream", () => {
    const source = { agentId: "chat", callPath: ["chat"] };
    const events: ThreadEvent[] = [
        {
            type: "turn-started",
            turnId: "turn-1",
            origin: "notification",
            openedAt: "2026-11-30T10:00:00.000Z",
            cursor: cursorAt(-1),
        },
        {
            type: "frame",
            turnId: "turn-1",
            frame: { type: "text-delta", text: "Done.", source },
            cursor: cursorAt(0),
        },
        {
            type: "turn-ended",
            turnId: "turn-1",
            outcome: "done",
            cursor: { ...cursorAt(0), frameOffset: -1 },
        },
    ];

    test("sends each event of the thread with its cursor as the SSE id and in the body", async () => {
        const response = await routesWith({ boot: readyBoot(fakeGateway([]), { events }) }).request(`/${A}/threads/${T}/stream`);
        expect(response.status).toBe(200);
        const text = await sseText(response);
        for (const event of events) expect(text).toContain(`id: ${encodeThreadCursor(event.cursor)}\n`);

        const frames = await framesOf(await routesWith({ boot: readyBoot(fakeGateway([]), { events }) }).request(`/${A}/threads/${T}/stream`));
        expect(frames).toEqual(events.map(({ cursor, ...body }) => ({ ...body, cursor: encodeThreadCursor(cursor) })));
    });

    test("streams the second view and its link on a file card from the harness", async () => {
        const view = FileViewSchema.parse({ kind: "table", source: { path: "/a1/cohort.csv" } });
        const beside = FileViewSchema.parse({ kind: "table", source: { path: "/a1/control.csv" } });
        const liveView = liveViewOf(view, {}, { view: beside, update: { form: "chart" }, isLinked: true });
        const data = fileReferenceCard("Cohort", [{ path: "cohort.csv" }], { liveView, callId: "call-1" });
        const frame = present(toChatFrame({ type: "data-file-reference", source, data }, source), "the file card frame");
        const boot = readyBoot(fakeGateway([]), { events: [{ type: "frame", turnId: "turn-1", frame, cursor: cursorAt(0) }] });
        const response = await routesWith({ boot }).request(`/${A}/threads/${T}/stream`);
        expect(response.status).toBe(200);
        expect(await framesOf(response)).toMatchObject([
            {
                type: "frame",
                frame: { type: "data-file-reference", liveView: { beside: { view: beside, update: { form: "chart" }, linked: true } } },
            },
        ]);
    });

    test("continues after the cursor of `Last-Event-ID`, and refuses a text that is no cursor", async () => {
        const reads: (ThreadCursor | undefined)[] = [];
        const routes = routesWith({ boot: readyBoot(fakeGateway([]), { events: [], reads }) });

        await sseText(
            await routes.request(`/${A}/threads/${T}/stream`, {
                headers: { "Last-Event-ID": encodeThreadCursor(cursorAt(4)) },
            }),
        );
        await sseText(await routes.request(`/${A}/threads/${T}/stream`));
        expect(reads).toStrictEqual([cursorAt(4), undefined]);

        const bad = await routes.request(`/${A}/threads/${T}/stream`, {
            headers: { "Last-Event-ID": "not-a-cursor" },
        });
        expect(bad.status).toBe(400);
        expect(reads).toHaveLength(2);
    });

    test("an archived thread gives 404 on the stream, the background calls, and the inbox", async () => {
        // The owner read finds the row of the analysis, and the live store holds no live row: the thread is archived.
        const routes = routesWith({
            boot: readyBoot(fakeGateway([]), { events }),
            store: memoryStore([]),
        });
        expect((await routes.request(`/${A}/threads/${T}/stream`)).status).toBe(404);
        expect((await routes.request(`/${A}/threads/${T}/background`)).status).toBe(404);
        expect((await routes.request(`/${A}/threads/${T}/inbox/m-new`, { method: "DELETE" })).status).toBe(404);
    });

    test("a thread of a different analysis or with no row gives 404 on stream", async () => {
        const routes = routesWith({
            boot: readyBoot(fakeGateway([]), { events }),
            store: memoryStore([conversationThread({ analysisId: "other" })]),
        });
        expect((await routes.request(`/${A}/threads/${T}/stream`)).status).toBe(404);
        expect((await routes.request(`/${A}/threads/new-thread/stream`)).status).toBe(404);
    });

    test("`from=start` reads from before the first event, and `Last-Event-ID` wins over it", async () => {
        const reads: (ThreadCursor | undefined)[] = [];
        const routes = routesWith({ boot: readyBoot(fakeGateway([]), { events: [], reads }) });
        await sseText(await routes.request(`/${A}/threads/${T}/stream?from=start`));
        await sseText(
            await routes.request(`/${A}/threads/${T}/stream?from=start`, {
                headers: { "Last-Event-ID": encodeThreadCursor(cursorAt(4)) },
            }),
        );
        expect(reads).toEqual([
            {
                turnId: null,
                frameOffset: -1,
                frameIndex: -1,
                shownChars: 0,
                itemSeq: 0,
                callSeq: 0,
                partSeq: 0,
            },
            cursorAt(4),
        ]);

        const bad = await routes.request(`/${A}/threads/${T}/stream?from=end`);
        expect(bad.status).toBe(400);
        expect(await bad.json()).toMatchObject({
            error: "validation_error",
            details: { fieldErrors: { from: ["must be start"] } },
        });
        expect(reads).toHaveLength(2);
    });

    test("an agent instance of the analysis streams", async () => {
        const planner = conversationThread({
            threadId: "planner-1",
            threadType: "planner",
            parentThreadId: T,
            parentSeq: 4,
        });
        const routes = routesWith({
            boot: readyBoot(fakeGateway([]), { events }),
            store: memoryStore([conversationThread(), planner]),
        });
        const frames = await framesOf(await routes.request(`/${A}/threads/planner-1/stream?from=start`));
        expect(frames).toHaveLength(events.length);
    });
});

describe("GET {T}/agents", () => {
    const planner: AgentInstance = {
        handle: "planner",
        kind: "planner",
        threadId: "planner-1",
        state: "asking",
        generation: 1,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
    };

    test("gives the agent instances of the thread in one page", async () => {
        const response = await routesWith({
            boot: readyBoot(fakeGateway([]), { agents: [planner] }),
        }).request(`/${A}/threads/${T}/agents`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            agents: [planner],
            total: 1,
            page: 0,
            perPage: 1,
            hasMore: false,
        });
    });

    test("a thread with no row or of a different analysis gives 404", async () => {
        const routes = routesWith({
            boot: readyBoot(fakeGateway([]), { agents: [planner] }),
            store: memoryStore([conversationThread({ analysisId: "other" })]),
        });
        expect((await routes.request(`/${A}/threads/new-thread/agents`)).status).toBe(404);
        expect((await routes.request(`/${A}/threads/${T}/agents`)).status).toBe(404);
    });
});

describe("DELETE {T}/inbox/:messageId", () => {
    test("withdraws a message that waits, and says when a turn took it already", async () => {
        const routes = routesWith();
        expect(await (await routes.request(`/${A}/threads/${T}/inbox/m-new`, { method: "DELETE" })).json()).toEqual({ kind: "withdrawn" });
        expect(await (await routes.request(`/${A}/threads/${T}/inbox/m-taken`, { method: "DELETE" })).json()).toEqual({ kind: "not_new" });
    });

    test("a thread of a different analysis or with no row gives 404", async () => {
        const routes = routesWith({ store: memoryStore([conversationThread({ analysisId: "other" })]) });
        expect((await routes.request(`/${A}/threads/${T}/inbox/m-new`, { method: "DELETE" })).status).toBe(404);
        expect((await routes.request(`/${A}/threads/unknown-thread/inbox/m-new`, { method: "DELETE" })).status).toBe(404);
    });
});

describe("GET {T}/background", () => {
    test("gives the background calls of the thread", async () => {
        const item: BackgroundItem = {
            id: "call-1",
            shortId: "c1",
            kind: "call",
            state: "running",
            title: "execute_command",
            startedAt: "2026-11-30T10:00:00.000Z",
            toolCallId: "tool-1",
            turnId: "turn-1",
            actions: ["stop"],
        };
        const response = await routesWith({
            boot: readyBoot(fakeGateway([]), { background: [item] }),
        }).request(`/${A}/threads/${T}/background`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            items: [item],
            total: 1,
            page: 0,
            perPage: 1,
            hasMore: false,
        });
    });
});

describe("the turn registry routes", () => {
    beforeEach(seedAnalysisRow);

    test("POST {T}/turns/:turnId/abort stops the turn through its signal, and the turn ends `aborted`", async () => {
        let sawAbort = false;
        const finished = gate();
        const routes = routesWith({
            flushPendingAdds: () => finished.open(),
            runTurn: async (args) => {
                args.onOpened?.("turn-1");
                await new Promise<void>((resolve) => args.signal.addEventListener("abort", () => resolve(), { once: true }));
                sawAbort = args.signal.aborted;
                return { kind: "aborted", opened: true };
            },
        });
        const { turnId } = sent.parse(await (await sendTo(routes)).json());

        const running = turnList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns`)));
        expect(running.turns.map((t) => [t.turnId, t.status])).toEqual([[turnId, "running"]]);
        expect(hasRunningTurn(A)).toBe(true);

        const aborted = await routes.request(`/${A}/threads/${T}/turns/${turnId}/abort`, {
            method: "POST",
        });
        expect(await aborted.json()).toEqual({ turnId, outcome: "aborting" });
        await finished.wait;
        expect(sawAbort).toBe(true);
        expect(turnSummary.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns/${turnId}`))).status).toBe("aborted");

        const again = await routes.request(`/${A}/threads/${T}/turns/${turnId}/abort`, {
            method: "POST",
        });
        expect(await again.json()).toEqual({ turnId, outcome: "already_ended" });
    });

    test("GET {T}/turns/:turnId?wait=end answers at the end of a running turn", async () => {
        const release = gate();
        const routes = routesWith({
            runTurn: async (args) => {
                args.onOpened?.("turn-1");
                await release.wait;
                return { kind: "ok", opened: true, finishReason: "stop", fallbackText: "" };
            },
        });
        await sendTo(routes);
        const waiting = routes.request(`/${A}/threads/${T}/turns/turn-1?wait=end`);
        release.open();

        expect(turnSummary.parse(await jsonBody(waiting)).status).toBe("done");
    });

    test("a turn id that the registry does not hold, or of a different thread, gives 404", async () => {
        const finished = gate();
        const routes = routesWith({
            flushPendingAdds: () => finished.open(),
            runTurn: (args) => {
                args.onOpened?.("turn-1");
                return Promise.resolve({
                    kind: "ok",
                    opened: true,
                    finishReason: "stop",
                    fallbackText: "",
                });
            },
        });
        expect((await routes.request(`/${A}/threads/${T}/turns/nope`)).status).toBe(404);
        expect((await routes.request(`/${A}/threads/${T}/turns/nope/abort`, { method: "POST" })).status).toBe(404);

        await sendTo(routes);
        await finished.wait;
        expect((await routes.request(`/${A}/threads/other/turns/turn-1`)).status).toBe(404);
    });

    test("a failed read of the turn that holds the thread gives 500 `internal_error` on the abort", async () => {
        const routes = routesWith({
            activeTurnId: () => errAsync({ type: "query_failed", op: "test", cause: "down" }),
        });
        const response = await routes.request(`/${A}/threads/${T}/turns/turn-recovered/abort`, {
            method: "POST",
        });
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });

    test("POST {T}/turns/:turnId/abort stops a turn that holds the thread and that the registry does not hold, through the harness", async () => {
        const stopped: string[] = [];
        const routes = routesWith({
            boot: readyBoot(fakeGateway([]), {}, (turnId) => {
                stopped.push(turnId);
                return Promise.resolve();
            }),
            activeTurnId: () => okAsync("turn-recovered"),
        });

        const response = await routes.request(`/${A}/threads/${T}/turns/turn-recovered/abort`, {
            method: "POST",
        });
        expect(await response.json()).toEqual({ turnId: "turn-recovered", outcome: "aborting" });
        expect(stopped).toEqual(["turn-recovered"]);
        expect((await routes.request(`/${A}/threads/${T}/turns/turn-other/abort`, { method: "POST" })).status).toBe(404);
        expect(stopped).toEqual(["turn-recovered"]);
    });

    test("GET {T}/turns gives a running turn that a recovery runs: it holds the thread with a live workflow, and the registry does not hold it", async () => {
        const reads: string[][] = [];
        const routes = routesWith({
            liveTurns: (_pool, threadIds) => {
                reads.push([...threadIds]);
                return okAsync([
                    {
                        turnId: "turn-recovered",
                        threadId: T,
                        analysisId: A,
                        startedAt: "2026-10-02T09:00:00.000Z",
                    },
                ]);
            },
        });

        const list = turnList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns`)));
        expect(list.turns).toEqual([
            {
                turnId: "turn-recovered",
                threadId: T,
                analysisId: A,
                status: "running",
                startedAt: "2026-10-02T09:00:00.000Z",
            },
        ]);
        expect(list.total).toBe(1);
        expect(reads).toEqual([[T]]);
        // The live turn of the thread is not a turn of a different analysis.
        expect(turnList.parse(await jsonBody(routes.request(`/other/threads/${T}/turns`))).turns).toEqual([]);
    });

    test("GET {T}/turns gives a turn that the registry holds one time, as the registry holds it", async () => {
        startTurn({ turnId: "turn-1", threadId: T, analysisId: A }, new Date("2026-10-02T10:00:00.000Z"), new AbortController());
        const routes = routesWith({
            liveTurns: () =>
                okAsync([
                    {
                        turnId: "turn-1",
                        threadId: T,
                        analysisId: A,
                        startedAt: "2026-10-02T09:59:59.000Z",
                    },
                ]),
        });

        const list = turnList.parse(await jsonBody(routes.request(`/${A}/threads/${T}/turns`)));
        expect(list.turns).toEqual([
            {
                turnId: "turn-1",
                threadId: T,
                analysisId: A,
                status: "running",
                startedAt: "2026-10-02T10:00:00.000Z",
            },
        ]);
    });

    test("GET {T}/turns gives 500 `internal_error` when the read of the live turns fails", async () => {
        const response = await routesWith({
            liveTurns: () => errAsync(new Error("workflow table down")),
        }).request(`/${A}/threads/${T}/turns`);
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });

    test("the turn routes need no runtime: they read the registry of the process", async () => {
        const response = await routesWith({ boot: idleBoot() }).request(`/${A}/threads/${T}/turns`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            turns: [],
            total: 0,
            page: 0,
            perPage: 100,
            hasMore: false,
        });
    });
});

describe("the ask routes", () => {
    const ask = (id: string, analysisId: string): PendingAsk => ({
        id,
        analysisId,
        userId: "local",
        threadId: T,
        runId: null,
        stepId: null,
        title: "Run a command",
        command: "rm -rf scratch",
        detail: null,
        createdAt: "2026-10-02T10:00:00.000Z",
    });

    test("GET {A}/asks gives the pending asks of the analysis alone", async () => {
        const routes = routesWith({
            boot: readyBoot(fakeGateway([ask("k1", A), ask("k2", "other")])),
        });
        const list = askList.parse(await jsonBody(routes.request(`/${A}/asks`)));
        expect(list.asks.map((a) => a.id)).toEqual(["k1"]);
        expect(list.total).toBe(1);
    });

    test("POST {A}/asks/:askId/answer applies the reply", async () => {
        const gateway = fakeGateway([ask("k1", A)]);
        const response = await routesWith({ boot: readyBoot(gateway) }).request(`/${A}/asks/k1/answer`, json("POST", { kind: "reject", feedback: "not now" }));
        expect(await response.json()).toEqual({ applied: true });
        expect(gateway.answers).toEqual([{ id: "k1", reply: { kind: "reject", feedback: "not now" } }]);
    });

    test("an answered ask gives 409 `conflict`, an unknown or foreign ask gives 404, and a bad reply gives 400", async () => {
        const terminal = await routesWith({
            boot: readyBoot(fakeGateway([], "already_terminal")),
        }).request(`/${A}/asks/k1/answer`, json("POST", { kind: "once" }));
        expect(terminal.status).toBe(409);
        expect(await terminal.json()).toEqual({
            error: "conflict",
            message: "The ask is already answered.",
        });

        const unknown = await routesWith({ boot: readyBoot(fakeGateway([], "not_found")) }).request(`/${A}/asks/k1/answer`, json("POST", { kind: "once" }));
        expect(unknown.status).toBe(404);

        const gateway = fakeGateway([ask("k2", "other")]);
        const foreign = await routesWith({ boot: readyBoot(gateway) }).request(`/${A}/asks/k2/answer`, json("POST", { kind: "always" }));
        expect(foreign.status).toBe(404);
        expect(gateway.answers).toEqual([]);

        const bad = await routesWith().request(`/${A}/asks/k1/answer`, json("POST", { kind: "maybe" }));
        expect(bad.status).toBe(400);
        expect(await bad.json()).toMatchObject({ error: "validation_error" });
    });
});

describe("the activity time of the analysis", () => {
    const SEEDED = 1_000;

    beforeEach(() => {
        freshDb();
        insertAnchor({
            id: "anchor-1",
            createdAt: 1,
            updatedAt: 1,
            cachedPath: "/tmp/a",
            markerWritten: false,
            lastSeen: 1,
        })._unsafeUnwrap();
        insertTestAnalysis({
            id: A,
            createdAt: SEEDED,
            updatedAt: SEEDED,
            name: asStr256("a"),
            slug: "a",
            anchorId: "anchor-1",
            projectId: "p1",
        });
    });

    function activityAt(): number {
        return present(
            listAnalysisPage({ projectId: null, sort: "created", limit: 10, offset: 0 })
                ._unsafeUnwrap()
                .items.find((item) => item.analysis.id === A),
        ).lastActivityAt;
    }

    const pendingAsk: PendingAsk = {
        id: "k1",
        analysisId: A,
        userId: "local",
        threadId: T,
        runId: null,
        stepId: null,
        title: "Run a command",
        command: "rm -rf scratch",
        detail: null,
        createdAt: "2026-10-02T10:00:00.000Z",
    };

    test("a turn raises it when the turn opens and again when the turn ends", async () => {
        const release = gate();
        const finished = gate();
        const routes = routesWith({
            flushPendingAdds: () => finished.open(),
            runTurn: async (args) => {
                args.onOpened?.(crypto.randomUUID());
                await release.wait;
                return { kind: "ok", opened: true, finishReason: "stop", fallbackText: "" };
            },
        });

        expect((await sendTo(routes)).status).toBe(202);
        const opened = activityAt();
        expect(opened).toBeGreaterThan(SEEDED);

        await Bun.sleep(5);
        release.open();
        await finished.wait;
        expect(activityAt()).toBeGreaterThan(opened);
    });

    test("a refused turn changes nothing", async () => {
        const routes = routesWith({ runTurn: () => Promise.resolve({ kind: "thread_gone" }) });

        const response = await sendTo(routes);

        expect(response.status).toBe(404);
        expect(activityAt()).toBe(SEEDED);
    });

    test("a turn that the draining server refuses changes nothing", async () => {
        refuseNewTurns();

        const response = await sendTo(routesWith());

        expect(response.status).toBe(503);
        expect(activityAt()).toBe(SEEDED);
    });

    test("an applied answer raises it", async () => {
        const response = await routesWith({ boot: readyBoot(fakeGateway([pendingAsk])) }).request(`/${A}/asks/k1/answer`, json("POST", { kind: "once" }));

        expect(response.status).toBe(200);
        expect(activityAt()).toBeGreaterThan(SEEDED);
    });

    test("an answer that is not applied changes nothing", async () => {
        for (const outcome of ["already_terminal", "not_found"] as const) {
            const response = await routesWith({
                boot: readyBoot(fakeGateway([], outcome)),
            }).request(`/${A}/asks/k1/answer`, json("POST", { kind: "once" }));
            expect(response.status).not.toBe(200);
        }
        const foreign = await routesWith({
            boot: readyBoot(fakeGateway([{ ...pendingAsk, analysisId: "other" }])),
        }).request(`/${A}/asks/k1/answer`, json("POST", { kind: "once" }));
        expect(foreign.status).toBe(404);

        expect(activityAt()).toBe(SEEDED);
    });
});

// One case for each credential source of a direct connection, and the cliproxy login. A source that the server reads
// again on a refused request needs no restart, thus only the environment sources name `inflexa server stop`.
describe("credentialRemedy", () => {
    test("a direct connection with no auth names INFLEXA_MODEL_API_KEY and the restart of the server", () => {
        expect(credentialRemedy({ provider: "anthropic", mode: "direct" })).toEqual({
            message:
                "The anthropic endpoint rejected your API key — check INFLEXA_MODEL_API_KEY, then run `inflexa server stop`. The next `inflexa` command starts the server with the new key.",
            auth: { provider: "anthropic", envVar: "INFLEXA_MODEL_API_KEY" },
        });
    });

    test("an env source names its variable as the envVar and in the message", () => {
        const remedy = credentialRemedy({ provider: "anthropic", mode: "direct", auth: { kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" } });
        expect(remedy.auth).toEqual({ provider: "anthropic", envVar: "ANTHROPIC_AUTH_TOKEN" });
        expect(remedy.message).toBe(
            "The anthropic endpoint rejected the token of ANTHROPIC_AUTH_TOKEN — check the variable, then run `inflexa server stop`. The next `inflexa` command starts the server with the new value.",
        );
    });

    test("a command source says to check the command, with no restart and no envVar", () => {
        expect(credentialRemedy({ provider: "openai", mode: "direct", auth: { kind: "command", command: "my-helper", scheme: "bearer" } })).toEqual({
            message: "The openai endpoint rejected the token of the credential command — check that the command prints a valid token.",
            auth: { provider: "openai" },
        });
    });

    test("scenario: a refused stored key names the write as its remedy — the remedy points at the settings of the AI connection, with no terminal command", () => {
        const remedy = credentialRemedy({ provider: "anthropic", mode: "direct", auth: { kind: "stored", scheme: "x-api-key" } });
        expect(remedy).toEqual({
            message: "The anthropic endpoint rejected the stored key — give a new key in the settings of the AI connection.",
            auth: { provider: "anthropic" },
        });
        expect(remedy.message).not.toContain("`");
    });

    test("a cliproxy connection names `inflexa up`", () => {
        const remedy = credentialRemedy({ provider: "anthropic", mode: "cliproxy" });
        expect(remedy.auth).toEqual({ provider: "anthropic" });
        expect(remedy.message).toContain("run `inflexa up` in a terminal to sign in again");
    });
});
