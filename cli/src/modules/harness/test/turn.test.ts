import { describe, expect, test } from "bun:test";
import { fixedTurnAgent, type ChatTurnEnd, type ChatTurns, type ChatTurnSession, type ChatTurnStart, type OpenChatTurnRequest } from "@inflexa-ai/harness";

import { buildChatSession, runChatTurn, turnSpend, type ChatTurnSeams, type RunChatTurnArgs, type TurnOutcome } from "../turn.ts";
import { present } from "../../../lib/present.ts";

// The engine is exercised offline: the chat turns of the harness are one injected fake, thus no Postgres, no
// model, and no credits. The harness suite pins what the turn itself stores.

const ANALYSIS_ID = "an-1";
const THREAD_ID = "t-1";
const TURN_ID = "turn-1";
const USER_INPUT = "hello";
const conversationAgent = fixedTurnAgent({ id: "conv", systemPrompt: "", model: "m", tools: [], maxIterations: 1 });
const session = buildChatSession(ANALYSIS_ID, THREAD_ID);

/**
 * A whole-turn rollup as a provider reports one. It carries the cache and reasoning breakdowns beside
 * the two headline counts, thus an engine that folded them in would show an inflated headline figure.
 */
const TURN_USAGE = { inputTokens: 12_400, outputTokens: 3100, cacheReadInputTokens: 9800, reasoningTokens: 900 } as const;

/** The end of a turn that ran. */
function ended(end: Partial<ChatTurnEnd> & Pick<ChatTurnEnd, "status">): ChatTurnEnd {
    return { durationMs: 5, opened: true, ...end };
}

type FakeChatTurns = ChatTurns & {
    readonly opens: { readonly session: ChatTurnSession; readonly request: OpenChatTurnRequest }[];
    readonly stops: string[];
};

/** Chat turns whose open gives `start`, and whose outcome gives `end`. */
function fakeChatTurns(
    opts: {
        readonly start?: ChatTurnStart;
        readonly end?: ChatTurnEnd | null;
        readonly onOpen?: () => void;
    } = {},
): FakeChatTurns {
    const opens: FakeChatTurns["opens"] = [];
    const stops: string[] = [];
    return {
        opens,
        stops,
        open: (openSession, request) => {
            opens.push({ session: openSession, request });
            opts.onOpen?.();
            return Promise.resolve(opts.start ?? { kind: "started", turnId: TURN_ID, itemId: request.messageId, agent: conversationAgent });
        },
        async *read() {},
        backgroundOf: () => Promise.resolve([]),
        instancesOf: () => Promise.resolve([]),
        async *readThread() {},
        withdraw: () => Promise.resolve({ kind: "not_found" }),
        interrupt: () => Promise.resolve({ kind: "not_found" }),
        threadCursor: () => Promise.resolve({ turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 }),
        attentionOf: () => Promise.resolve(null),
        stop: (turnId) => {
            stops.push(turnId);
            return Promise.resolve();
        },
        stopCall: () => Promise.resolve({ kind: "not_found" }),
        readCall: async function* () {},
        answer: () => Promise.resolve("not_found"),
        outcome: () => Promise.resolve(opts.end === undefined ? ended({ status: "done", finishReason: "stop" }) : opts.end),
    };
}

/** Drive one turn over `chatTurns`, filling the fixed primitives. */
function runWith(
    chatTurns: ChatTurns,
    opts: {
        readonly readAuthor?: ChatTurnSeams["readAuthor"];
        readonly signal?: AbortSignal;
        readonly onOpened?: (turnId: string) => void;
        readonly references?: RunChatTurnArgs["references"];
    } = {},
): Promise<TurnOutcome> {
    return runChatTurn(
        {
            chatTurns,
            session,
            signal: opts.signal ?? new AbortController().signal,
            analysisId: ANALYSIS_ID,
            threadId: THREAD_ID,
            messageId: "message-1",
            userInput: USER_INPUT,
            references: opts.references,
            onOpened: opts.onOpened,
        },
        { readAuthor: opts.readAuthor ?? (() => null) },
    );
}

describe("buildChatSession", () => {
    test("scopes the session to the thread and leaves the provenance to the harness", () => {
        const s = buildChatSession("an-9", "p-9", "t-9");
        expect("provenance" in s).toBe(false);
        expect(s.scope).toEqual({ kind: "analysis", analysisId: "an-9", projectId: "p-9", threadId: "t-9" });
        expect(s.identity).toEqual({ user: "local", org: "local" });
    });

    test("the scope carries the thread key when a thread is named", () => {
        expect(Object.hasOwn(buildChatSession("an-9", "p-9", "t-9").scope, "threadId")).toBe(true);
    });

    test("the scope carries no thread key when no thread is named", () => {
        const scope = buildChatSession("an-9", "p-9").scope;

        expect(Object.hasOwn(scope, "threadId")).toBe(false);
        expect(scope).toEqual({ kind: "analysis", analysisId: "an-9", projectId: "p-9" });
    });
});

describe("turnSpend", () => {
    test("copies the rollup under its own key and gives a store fault under its own key", () => {
        const live = { inputTokens: 100, outputTokens: 10 };

        const spend = turnSpend({ turnUsage: live, storeFailed: true });
        live.inputTokens = 999_999;

        expect(Object.hasOwn(spend, "turnUsage")).toBe(true);
        expect(spend.turnUsage).toEqual({ inputTokens: 100, outputTokens: 10 });
        expect(Object.hasOwn(spend, "storeFailed")).toBe(true);
        expect(spend.storeFailed).toBe(true);
    });

    test("leaves each key out when the turn reported nothing", () => {
        const spend = turnSpend({});

        expect(Object.hasOwn(spend, "turnUsage")).toBe(false);
        expect(Object.hasOwn(spend, "storeFailed")).toBe(false);
    });

    test("a store fault that is false gives no key, never `false`", () => {
        const spend = turnSpend({ storeFailed: false });

        expect(Object.hasOwn(spend, "storeFailed")).toBe(false);
    });

    test("an outcome that ended without a store fault carries no storeFailed key", async () => {
        const outcome = await runWith(fakeChatTurns({ end: ended({ status: "done", finishReason: "stop", storeFailed: false }) }));

        expect(Object.hasOwn(outcome, "storeFailed")).toBe(false);
    });
});

describe("runChatTurn maps the outcome of the turn workflow", () => {
    test("a done turn is ok, with its final text and no store fault", async () => {
        const outcome = await runWith(fakeChatTurns({ end: ended({ status: "done", finishReason: "stop", fallbackText: "the answer" }) }));

        expect(outcome).toEqual({ kind: "ok", opened: true, finishReason: "stop", fallbackText: "the answer" });
    });

    test("a content-filter finish is filtered, with the endpoint's own word", async () => {
        const outcome = await runWith(
            fakeChatTurns({ end: ended({ status: "done", finishReason: "content-filter", rawFinishReason: "refusal", fallbackText: "the answer" }) }),
        );

        expect(outcome).toMatchObject({ kind: "filtered", opened: true, fallbackText: "the answer", rawFinishReason: "refusal" });
    });

    test("an aborted outcome is aborted", async () => {
        expect(await runWith(fakeChatTurns({ end: ended({ status: "aborted" }) }))).toEqual({ kind: "aborted", opened: true });
    });

    test("a failed outcome is failed and carries the text and the code of the failure", async () => {
        const outcome = await runWith(
            fakeChatTurns({ end: ended({ status: "failed", reason: "The model endpoint refused the credential.", code: "credential" }) }),
        );

        expect(outcome).toEqual({ kind: "failed", opened: true, reason: "The model endpoint refused the credential.", code: "credential" });
    });

    test("a workflow that ended with no outcome is a failure", async () => {
        expect(await runWith(fakeChatTurns({ end: null }))).toMatchObject({ kind: "failed", reason: "The turn ended with no outcome." });
    });

    test("each kind that ran carries opened as the harness gave it", async () => {
        const outcomes = await Promise.all(
            [
                ended({ status: "done", finishReason: "stop", opened: false }),
                ended({ status: "done", finishReason: "content-filter", opened: false }),
                ended({ status: "aborted", opened: false }),
                ended({ status: "failed", reason: "The model request failed.", opened: false }),
            ].map((end) => runWith(fakeChatTurns({ end }))),
        );

        expect(outcomes.map((outcome) => [outcome.kind, "opened" in outcome ? outcome.opened : undefined])).toEqual([
            ["ok", false],
            ["filtered", false],
            ["aborted", false],
            ["failed", false],
        ]);
    });

    test("a store fault rides as storeFailed, orthogonal to the outcome", async () => {
        const outcome = await runWith(fakeChatTurns({ end: ended({ status: "done", finishReason: "stop", storeFailed: true, fallbackText: "the answer" }) }));

        expect(Object.hasOwn(outcome, "storeFailed")).toBe(true);
        expect(outcome).toEqual({ kind: "ok", opened: true, finishReason: "stop", fallbackText: "the answer", storeFailed: true });
    });
});

describe("runChatTurn gives each refusal of the open", () => {
    test("a failed preparation is prepare_failed with its cause", async () => {
        const cause = new Error("pg unreachable");

        expect(await runWith(fakeChatTurns({ start: { kind: "prepare_failed", cause } }))).toEqual({ kind: "prepare_failed", cause });
    });

    test("a message id of a different message is message_id_in_use", async () => {
        expect(await runWith(fakeChatTurns({ start: { kind: "message_id_in_use" } }))).toEqual({ kind: "message_id_in_use" });
    });

    test("a reference that the harness refuses is invalid_references with its reason", async () => {
        const start = { kind: "invalid_references", reason: "reference [0].path must not be empty or have leading/trailing whitespace" } as const;

        expect(await runWith(fakeChatTurns({ start }))).toEqual(start);
    });

    test("a thread of a different analysis is thread_gone", async () => {
        expect(await runWith(fakeChatTurns({ start: { kind: "not_found" } }))).toEqual({ kind: "thread_gone" });
    });

    test("an unregistered thread type is agent_unresolved with the type", async () => {
        expect(await runWith(fakeChatTurns({ start: { kind: "agent_unresolved", threadType: "report" } }))).toEqual({
            kind: "agent_unresolved",
            threadType: "report",
        });
    });

    test("a thread with a turn that runs takes the message as queued, and the engine opens no turn of its own", async () => {
        const opened: string[] = [];

        const outcome = await runWith(fakeChatTurns({ start: { kind: "queued", turnId: "turn-running", itemId: "item-1" } }), {
            onOpened: (turnId) => opened.push(turnId),
        });

        expect(outcome).toEqual({ kind: "queued", turnId: "turn-running", itemId: "item-1" });
        expect(opened).toEqual([]);
    });
});

describe("runChatTurn carries the turn's usage rollup", () => {
    test("a turn carries the rollup of the harness whole, per quantity", async () => {
        const outcome = await runWith(fakeChatTurns({ end: ended({ status: "done", finishReason: "stop", turnUsage: { ...TURN_USAGE } }) }));

        expect(Object.hasOwn(outcome, "turnUsage")).toBe(true);
        expect(outcome.kind === "ok" ? outcome.turnUsage : undefined).toEqual(TURN_USAGE);
    });

    test("an interrupted turn carries what it spent before the abort", async () => {
        const outcome = await runWith(fakeChatTurns({ end: ended({ status: "aborted", turnUsage: { inputTokens: 800, outputTokens: 120 } }) }));

        expect(outcome.kind === "aborted" ? outcome.turnUsage : undefined).toEqual({ inputTokens: 800, outputTokens: 120 });
    });

    test("a turn whose calls reported nothing carries NO rollup key", async () => {
        expect("turnUsage" in (await runWith(fakeChatTurns()))).toBe(false);
    });

    test("the carried rollup is a copy, thus a later change of the value of the harness cannot reach it", async () => {
        const live = { inputTokens: 100, outputTokens: 10 };

        const outcome = await runWith(fakeChatTurns({ end: ended({ status: "done", finishReason: "stop", turnUsage: live }) }));
        live.inputTokens = 999_999;

        expect(outcome.kind === "ok" ? outcome.turnUsage?.inputTokens : undefined).toBe(100);
    });
});

describe("runChatTurn drives the turn", () => {
    test("the open names the turn, and the outcome comes from the end of the turn", async () => {
        const opened: string[] = [];

        const outcome = await runWith(fakeChatTurns(), { onOpened: (turnId) => opened.push(turnId) });

        expect(opened).toEqual([TURN_ID]);
        expect(outcome).toEqual({ kind: "ok", opened: true, fallbackText: "", finishReason: "stop" });
    });

    test("an abort of the surface stops the turn by its id", async () => {
        const controller = new AbortController();
        const chatTurns = fakeChatTurns({ end: ended({ status: "aborted" }) });

        const running = runWith(chatTurns, { signal: controller.signal, onOpened: () => controller.abort() });

        expect(await running).toEqual({ kind: "aborted", opened: true });
        expect(chatTurns.stops).toEqual([TURN_ID]);
    });

    test("the open carries the session, the user input, and the start time, and no cache policy", async () => {
        const chatTurns = fakeChatTurns();
        const before = Date.now();

        await runWith(chatTurns);

        const { session: openSession, request } = present(chatTurns.opens[0]);
        expect(openSession).toBe(session);
        expect(request).toMatchObject({ analysisId: ANALYSIS_ID, threadId: THREAD_ID, messageId: "message-1", userInput: USER_INPUT });
        expect(request.startedAtMs).toBeGreaterThanOrEqual(before);
        // With no policy, the root loop uses the 1-hour default of the harness.
        expect("promptCache" in request).toBe(false);
    });

    test("the open carries the references of the message", async () => {
        const chatTurns = fakeChatTurns();
        const references = [{ kind: "quote", reportId: "r-1", blockId: "c1", text: "TP53 rises" }] as const;

        await runWith(chatTurns, { references });

        expect(present(chatTurns.opens[0]).request.references).toEqual(references);
    });
});

describe("the author of a chat turn", () => {
    const AUTHOR = "ada@example.com";

    test("a signed-in identity rides to the harness as the author of the opening", async () => {
        const chatTurns = fakeChatTurns();

        await runWith(chatTurns, { readAuthor: () => AUTHOR });

        expect(present(chatTurns.opens[0]).request.author).toBe(AUTHOR);
    });

    test("a signed-out identity carries NO author key — an absent sender is absent, never empty", async () => {
        const chatTurns = fakeChatTurns();

        await runWith(chatTurns, { readAuthor: () => null });

        expect("author" in present(chatTurns.opens[0]).request).toBe(false);
    });

    test("an empty email carries no author key", async () => {
        const chatTurns = fakeChatTurns();

        await runWith(chatTurns, { readAuthor: () => "" });

        expect("author" in present(chatTurns.opens[0]).request).toBe(false);
    });

    test("each turn reads the identity again, so a sign-in between two turns reaches the second", async () => {
        const chatTurns = fakeChatTurns();
        const authors = ["first@example.com", "second@example.com"];
        let call = 0;
        const readAuthor = (): string | null => authors[call++] ?? null;

        await runWith(chatTurns, { readAuthor });
        await runWith(chatTurns, { readAuthor });

        expect(chatTurns.opens.map((open) => open.request.author)).toEqual(authors);
    });

    test("a sign-out DURING the turn does not erase the author of that turn", async () => {
        let signedIn = true;
        const chatTurns = fakeChatTurns({
            onOpen: () => {
                signedIn = false;
            },
        });

        await runWith(chatTurns, { readAuthor: () => (signedIn ? AUTHOR : null) });

        expect(present(chatTurns.opens[0]).request.author).toBe(AUTHOR);
    });
});
