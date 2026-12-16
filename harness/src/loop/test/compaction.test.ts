import { afterEach, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { APICallError } from "@ai-sdk/provider";
import { ok } from "neverthrow";
import { z } from "zod";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { contextRecordMessage, observationMarkerMessage, withRequestInputTokens } from "../../memory/ai-sdk-message-storage.js";
import { summaryMarkerMessage } from "../../memory/test/legacy-markers.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../testing.js";
import { defineTool } from "../../tools/define-tool.js";
import { countTokens } from "../../memory/count-tokens.js";
import { LOG_MAX_TOKENS, rulesForContextWindow, type CompactionPolicy } from "../compaction.js";
import { continueLoop, runLoop, type LoopOptions } from "../run-loop.js";
import { credentialGuard, TurnCredentialMissingError } from "../turn-credentials.js";
import type { ChatProvider } from "../../providers/types.js";
import type { AgentDefinition, EmitFn, LoopMessage } from "../types.js";

describe("rulesForContextWindow", () => {
    it("keeps the declared hard cap when the window is absent", () => {
        const rules = { hardCap: 180_000 };
        expect(rulesForContextWindow(rules, undefined)).toBe(rules);
    });

    it("keeps the declared hard cap under a large window, and lowers it to 90% of a small window", () => {
        expect(rulesForContextWindow({ hardCap: 180_000 }, 1_000_000)).toEqual({ hardCap: 180_000 });
        expect(rulesForContextWindow({ hardCap: 180_000 }, 200_000)).toEqual({ hardCap: 180_000 });
        expect(rulesForContextWindow({ hardCap: 180_000 }, 100_000)).toEqual({ hardCap: 90_000 });
    });
});

const echo = defineTool({
    id: "echo",
    description: "Echo the text.",
    inputSchema: z.object({ text: z.string() }),
    view: "none",
    describeCall: "none",
    execute: (input) => Promise.resolve(ok({ echoed: input.text })),
});

const agent: AgentDefinition = { id: "chat-agent", systemPrompt: "You are a test agent.", model: "scripted-model", tools: [echo], maxIterations: 5 };

const DATE = "2026-12-15";

const user = (content: string): LoopMessage => ({ role: "user", content });

const providerFailure = (statusCode: number, message: string): APICallError =>
    new APICallError({ message, url: "https://model.test", requestBodyValues: {}, statusCode, isRetryable: false });

/** A text of about `tokens` tokens. */
const words = (tokens: number): string => "word ".repeat(tokens);

function textsOf(call: LanguageModelV4CallOptions | undefined): string[] {
    return (call?.prompt ?? []).flatMap((message) => {
        if (message.role === "system") return [];
        return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    });
}

function systemOf(call: LanguageModelV4CallOptions | undefined): string {
    return (call?.prompt ?? []).flatMap((message) => (message.role === "system" ? [message.content] : [])).join("\n");
}

type Emitted = Parameters<EmitFn>[0];

const CompactionDataSchema = z.looseObject({ id: z.string(), status: z.string(), tokensBefore: z.number(), trigger: z.string().optional() });

function compactionParts(events: readonly Emitted[]): z.infer<typeof CompactionDataSchema>[] {
    return events.flatMap((event) => (event.type === "data-compaction" && "data" in event ? [CompactionDataSchema.parse(event.data)] : []));
}

type Setup = {
    readonly chat: readonly ScriptStep[];
    readonly observer: readonly ScriptStep[];
    readonly chatModelId?: string;
    readonly hardCap?: number;
    readonly cold?: boolean;
    readonly middleware?: CompactionPolicy["middleware"];
    readonly extra?: Partial<LoopOptions>;
};

function loopOptions(setup: Setup) {
    const chat = scriptedModel(setup.chat, { modelId: setup.chatModelId });
    const observer = scriptedModel(setup.observer, { modelId: "small-model" });
    const events: Emitted[] = [];
    const policy: CompactionPolicy = {
        hardCap: setup.hardCap ?? 500,
        cold: setup.cold ?? false,
        observer: { provider: observer.provider, model: "small-model" },
        date: DATE,
        keepFirstTurn: false,
        recordsAfter: () => Promise.resolve([user("[Working Memory]\nThe goal holds.")]),
        middleware: setup.middleware,
    };
    const opts: LoopOptions = {
        provider: chat.provider,
        signal: new AbortController().signal,
        emit: (event) => {
            events.push(event);
        },
        promptCache: "off",
        compaction: policy,
        ...setup.extra,
    };
    return { opts, chatCalls: chat.calls, observerCalls: observer.calls, events };
}

describe("runLoop — the hard cap", () => {
    it("runs a pass on the observer model between two rounds, and the next request sends the new view", async () => {
        const { opts, chatCalls, observerCalls, events } = loopOptions({
            chat: [{ ...callTools(toolCall("c1", "echo", { text: "a" })), usage: { inputTokens: 900, outputTokens: 10 } }, reply([text("done")])],
            observer: [reply([text("- [high] The user asked to echo a.")])],
        });

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(result.finish.reason).toBe("stop");
        expect(observerCalls).toHaveLength(1);
        expect(systemOf(observerCalls[0])).toContain("# Observer");
        expect(textsOf(observerCalls[0]).join("\n")).toContain('{"role":"user","parts":[{"kind":"text","text":"go"}]}');
        expect(textsOf(chatCalls[1])).toEqual([`[Observation Log]\n## ${DATE}\n\n- [high] The user asked to echo a.`, "[Working Memory]\nThe goal holds."]);
        const [running, done] = compactionParts(events);
        expect(running).toMatchObject({ status: "running", trigger: "mid-turn", tokensBefore: 900 });
        expect(done).toMatchObject({ status: "done", trigger: "mid-turn", tokensBefore: 900, id: running?.id });
    });

    it("streams no text of the pass to the surface", async () => {
        const streamed: string[] = [];
        const { opts } = loopOptions({
            chat: [{ ...callTools(toolCall("c1", "echo", { text: "a" })), usage: { inputTokens: 900, outputTokens: 10 } }, reply([text("done")])],
            observer: [reply([text("- [high] OBSERVED")])],
            extra: { onText: (delta) => void streamed.push(delta) },
        });

        await runLoop(agent, [user("go")], makeSession(), opts);

        expect(streamed.join("")).toBe("done");
    });

    it("does not run a pass in a follow-up request", async () => {
        const conversation = [user("go"), withRequestInputTokens({ role: "assistant", content: "earlier reply" }, 900)];
        const { opts, chatCalls, observerCalls, events } = loopOptions({ chat: [reply([text("summary of the step")])], observer: [] });

        await continueLoop(agent, conversation, { text: "Write the summary.", mask: "none", maxRequests: 1 }, makeSession(), opts);

        expect(chatCalls).toHaveLength(1);
        expect(observerCalls).toHaveLength(0);
        expect(compactionParts(events)).toEqual([]);
    });

    it("keeps the view when the provider refuses the observer, logs one error with the status, and runs no more pass", async () => {
        const logger = createCapturingLogger();
        const refused = new APICallError({
            message: "request too large",
            url: "https://model.test",
            requestBodyValues: {},
            statusCode: 413,
            isRetryable: false,
        });
        const { opts, chatCalls, observerCalls, events } = loopOptions({
            chat: [
                { ...callTools(toolCall("c1", "echo", { text: "a" })), usage: { inputTokens: 900, outputTokens: 10 } },
                { ...callTools(toolCall("c2", "echo", { text: "b" })), usage: { inputTokens: 950, outputTokens: 10 } },
                reply([text("done")]),
            ],
            observer: [{ fail: refused }],
            extra: { logger },
        });

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(result.finish.reason).toBe("stop");
        expect(observerCalls).toHaveLength(1);
        expect(textsOf(chatCalls[1])[0]).toBe("go");
        expect(compactionParts(events)).toMatchObject([{ status: "running" }, { status: "failed" }]);
        const errors = logger.records.filter((record) => record.level === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]?.fields).toMatchObject({ status: 413 });
    });

    it("fails the pass on an observer reply with no text, and appends no marker", async () => {
        const { opts, chatCalls } = loopOptions({
            chat: [{ ...callTools(toolCall("c1", "echo", { text: "a" })), usage: { inputTokens: 900, outputTokens: 10 } }, reply([text("done")])],
            observer: [reply([])],
        });

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(textsOf(chatCalls[1])[0]).toBe("go");
        expect(
            result.messages.some(
                (message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("[Observation Log]"),
            ),
        ).toBe(false);
    });

    it("stops the passes when the first request after a marker still passes the hard cap", async () => {
        const logger = createCapturingLogger();
        const { opts, observerCalls } = loopOptions({
            chat: [
                { ...callTools(toolCall("c1", "echo", { text: "a" })), usage: { inputTokens: 900, outputTokens: 10 } },
                { ...callTools(toolCall("c2", "echo", { text: "b" })), usage: { inputTokens: 900, outputTokens: 10 } },
                reply([text("done")]),
            ],
            observer: [reply([text("- [high] A large log.")])],
            extra: { logger },
        });

        await runLoop(agent, [user("go")], makeSession(), opts);

        expect(observerCalls).toHaveLength(1);
        expect(logger.records.some((record) => record.level === "warn" && record.msg.includes("still exceeds the hard cap"))).toBe(true);
    });
});

describe("runLoop — the start of a turn", () => {
    const tail = (tokens: number): LoopMessage[] => [
        user(`old question ${words(tokens)}`),
        withRequestInputTokens({ role: "assistant", content: "old answer" }, tokens),
    ];

    it("runs a pass before the input joins when the start is cold and the unobserved messages hold at least 30,000 tokens", async () => {
        const { opts, chatCalls, observerCalls, events } = loopOptions({
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] The user asked an old question.")])],
            hardCap: 180_000,
            cold: true,
            extra: { turnInput: [user("new question")] },
        });

        const result = await runLoop(agent, tail(40_000), makeSession(), opts);

        expect(observerCalls).toHaveLength(1);
        expect(textsOf(chatCalls[0])).toEqual([
            `[Observation Log]\n## ${DATE}\n\n- [high] The user asked an old question.`,
            "[Working Memory]\nThe goal holds.",
            "new question",
        ]);
        expect(compactionParts(events)).toMatchObject([
            { status: "running", trigger: "turn-start", tokensBefore: 40_000 },
            { status: "done", trigger: "turn-start" },
        ]);
        expect(result.finish.reason).toBe("stop");
    });

    it("runs no pass at a warm start under the hard cap", async () => {
        const { opts, chatCalls, observerCalls } = loopOptions({
            chat: [reply([text("answer")])],
            observer: [],
            hardCap: 180_000,
            cold: false,
            extra: { turnInput: [user("new question")] },
        });

        await runLoop(agent, tail(120_000), makeSession(), opts);

        expect(observerCalls).toHaveLength(0);
        expect(textsOf(chatCalls[0]).at(-1)).toBe("new question");
    });

    it("runs no pass at a cold start with a small tail", async () => {
        const { opts, observerCalls } = loopOptions({
            chat: [reply([text("answer")])],
            observer: [],
            hardCap: 180_000,
            cold: true,
            extra: { turnInput: [user("new question")] },
        });

        await runLoop(agent, tail(5_000), makeSession(), opts);

        expect(observerCalls).toHaveLength(0);
    });

    it("counts no reasoning and no record in the tail of a cold start", async () => {
        const { opts, observerCalls } = loopOptions({
            chat: [reply([text("answer")])],
            observer: [],
            hardCap: 180_000,
            cold: true,
            extra: { turnInput: [user("new question")] },
        });
        const thought: LoopMessage = {
            role: "assistant",
            content: [
                { type: "reasoning", text: words(40_000) },
                { type: "text", text: "ok" },
            ],
        };

        await runLoop(agent, [...tail(5_000), thought, contextRecordMessage("working-memory", `[Working Memory]\n${words(40_000)}`)], makeSession(), opts);

        expect(observerCalls).toHaveLength(0);
    });

    it("runs a pass at a warm start past the hard cap", async () => {
        const initial = [user("old question"), withRequestInputTokens({ role: "assistant", content: "old answer" }, 190_000)];
        const { opts, observerCalls, events } = loopOptions({
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] OBSERVED")])],
            hardCap: 180_000,
            cold: false,
            extra: { turnInput: [user("new question")] },
        });

        await runLoop(agent, initial, makeSession(), opts);

        expect(observerCalls).toHaveLength(1);
        expect(compactionParts(events)[0]).toMatchObject({ trigger: "turn-start", tokensBefore: 190_000 });
    });

    it("ends the run as aborted when an abort stops the turn-start pass, and the input does not join", async () => {
        const controller = new AbortController();
        const abort = new DOMException("The user stopped the turn.", "AbortError");
        const { opts } = loopOptions({
            chat: [],
            observer: [
                () => {
                    controller.abort(abort);
                    return { fail: abort };
                },
            ],
            hardCap: 180_000,
            cold: true,
            extra: { turnInput: [user("new question")], signal: controller.signal },
        });

        const result = await runLoop(agent, tail(40_000), makeSession(), opts);

        expect(result.finish.reason).toBe("aborted");
        expect(result.messages.some((message) => message.role === "user" && message.content === "new question")).toBe(false);
    });
});

describe("runLoop — the log", () => {
    const cold = { hardCap: 180_000, cold: true, extra: { turnInput: [user("new question")] } };

    it("gives the observer the current log and only the later messages, and keeps the first observations", async () => {
        const marker = observationMarkerMessage(`## 2026-12-01\n\n- [high] FIRST`, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 });
        const initial = [
            user("before the marker"),
            marker,
            user(`after the marker ${words(35_000)}`),
            withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000),
        ];
        const { opts, chatCalls, observerCalls } = loopOptions({ ...cold, chat: [reply([text("answer")])], observer: [reply([text("- [high] SECOND")])] });

        await runLoop(agent, initial, makeSession(), opts);

        const request = textsOf(observerCalls[0]).join("\n");
        expect(request).toContain("- [high] FIRST");
        expect(request).toContain('{"role":"user","parts":[{"kind":"text","text":"after the marker');
        expect(request).not.toContain("before the marker");
        expect(textsOf(chatCalls[0])[0]).toBe(`[Observation Log]\n## 2026-12-01\n\n- [high] FIRST\n\n## ${DATE}\n\n- [high] SECOND`);
    });

    it("carries the summary of an older harness into the log", async () => {
        const summary = summaryMarkerMessage("OLD SUMMARY", { kind: "summary", id: "s1", tokensBefore: 1, durationMs: 1 });
        const initial = [summary, user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000)];
        const { opts, chatCalls } = loopOptions({ ...cold, chat: [reply([text("answer")])], observer: [reply([text("- [high] NEW")])] });

        await runLoop(agent, initial, makeSession(), opts);

        expect(textsOf(chatCalls[0])[0]).toBe(`[Observation Log]\n[Conversation Summary]\nOLD SUMMARY\n\n## ${DATE}\n\n- [high] NEW`);
    });

    it("observes a long span in chunks, and each later chunk gets the observations before it", async () => {
        const initial = [
            user(`part one ${words(30_000)}`),
            withRequestInputTokens({ role: "assistant", content: "one" }, 30_000),
            user(`part two ${words(30_000)}`),
            withRequestInputTokens({ role: "assistant", content: "two" }, 60_000),
        ];
        const { opts, observerCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] ONE")]), reply([text("- [high] TWO")])],
        });

        await runLoop(agent, initial, makeSession(), opts);

        expect(observerCalls).toHaveLength(2);
        expect(textsOf(observerCalls[0]).join("\n")).toContain('"text":"part one');
        expect(textsOf(observerCalls[1]).join("\n")).toContain("- [high] ONE");
        expect(textsOf(observerCalls[1]).join("\n")).toContain('"text":"part two');
    });

    it("bounds the log that a later chunk gets when the observations of an earlier chunk pass the bound", async () => {
        const front = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `- [low] ${n} ${words(9_000)}`).join("\n");
        const initial = [
            observationMarkerMessage(front, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 }),
            user(`part one ${words(30_000)}`),
            withRequestInputTokens({ role: "assistant", content: "one" }, 30_000),
            user(`part two ${words(30_000)}`),
            withRequestInputTokens({ role: "assistant", content: "two" }, 60_000),
        ];
        const { opts, observerCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text(`- [high] ONE ${words(10_000)}`)]), reply([text("- [high] TWO")]), reply([])],
        });

        await runLoop(agent, initial, makeSession(), opts);

        const request = textsOf(observerCalls[1]).join("\n");
        const log = request.slice(request.indexOf("<log>\n") + "<log>\n".length, request.indexOf("\n</log>"));
        expect(log).toContain("- [high] ONE");
        expect(countTokens(log)).toBeLessThanOrEqual(LOG_MAX_TOKENS);
    });

    it("reflects a log over 40,000 tokens, and the marker holds the reflected log", async () => {
        const marker = observationMarkerMessage(`- [low] ${words(41_000)}`, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 });
        const initial = [marker, user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000)];
        const { opts, chatCalls, observerCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] NEW")]), reply([text("## 2026-12-15\n\n- [high] CONDENSED")])],
        });

        await runLoop(agent, initial, makeSession(), opts);

        expect(observerCalls).toHaveLength(2);
        expect(systemOf(observerCalls[1])).toContain("# Reflector");
        expect(textsOf(chatCalls[0])[0]).toBe("[Observation Log]\n## 2026-12-15\n\n- [high] CONDENSED");
    });

    it("keeps the log that it got when the reflection gives no text, and logs a warning", async () => {
        const logger = createCapturingLogger();
        const big = `- [low] ${words(41_000)}`;
        const marker = observationMarkerMessage(big, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 });
        const initial = [marker, user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000)];
        const { opts, chatCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] NEW")]), reply([])],
            extra: { ...cold.extra, logger },
        });

        await runLoop(agent, initial, makeSession(), opts);

        expect(textsOf(chatCalls[0])[0]).toBe(`[Observation Log]\n${big.trimEnd()}\n\n## ${DATE}\n\n- [high] NEW`);
        expect(logger.records.some((record) => record.level === "warn" && record.msg.includes("reflection gave no shorter log"))).toBe(true);
    });

    it("logs the error of a reflector request that fails, and keeps the log that it got", async () => {
        const logger = createCapturingLogger();
        const big = `- [low] ${words(41_000)}`;
        const marker = observationMarkerMessage(big, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 });
        const unprocessable = providerFailure(422, "unprocessable request");
        const { opts, chatCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] NEW")]), { fail: unprocessable }],
            extra: { ...cold.extra, logger },
        });

        await runLoop(
            agent,
            [marker, user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000)],
            makeSession(),
            opts,
        );

        expect(textsOf(chatCalls[0])[0]).toBe(`[Observation Log]\n${big.trimEnd()}\n\n## ${DATE}\n\n- [high] NEW`);
        const warned = logger.records.find((record) => record.msg.includes("reflection gave no shorter log"));
        expect(warned?.fields).toMatchObject({ reason: "the request failed" });
        const errText = warned?.fields["err"];
        expect(typeof errText === "string" ? errText : "").toContain("unprocessable request");
    });

    it("gives the first observer request a log within the bound when the stored log passes it", async () => {
        const front = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `- [low] ${n} ${words(9_000)}`).join("\n");
        const marker = observationMarkerMessage(front, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 });
        const { opts, observerCalls } = loopOptions({ ...cold, chat: [reply([text("answer")])], observer: [reply([text("- [high] NEW")]), reply([])] });

        await runLoop(
            agent,
            [marker, user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000)],
            makeSession(),
            opts,
        );

        const request = textsOf(observerCalls[0]).join("\n");
        const log = request.slice(request.indexOf("<log>\n") + "<log>\n".length, request.indexOf("\n</log>"));
        expect(countTokens(log)).toBeLessThanOrEqual(LOG_MAX_TOKENS);
    });

    it("stores a `<` of an observation as a `<`, and not as the escape of the request", async () => {
        const { opts, chatCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] padj \\u003c 0.05 and q \\u003C 0.1 for GENE1")])],
        });

        await runLoop(agent, [user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 40_000)], makeSession(), opts);

        expect(textsOf(chatCalls[0])[0]).toBe(`[Observation Log]\n## ${DATE}\n\n- [high] padj < 0.05 and q < 0.1 for GENE1`);
    });

    it("keeps the log that it got when the reflection is not shorter", async () => {
        const big = `- [low] ${words(41_000)}`;
        const marker = observationMarkerMessage(big, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 });
        const initial = [marker, user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000)];
        const { opts, chatCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] NEW")]), reply([text(`${big} ${words(100)}`)])],
        });

        await runLoop(agent, initial, makeSession(), opts);

        expect(textsOf(chatCalls[0])[0]).toBe(`[Observation Log]\n${big.trimEnd()}\n\n## ${DATE}\n\n- [high] NEW`);
    });

    it("ends the pass and not the turn when an observer request fails with no pause", async () => {
        const logger = createCapturingLogger();
        const unprocessable = providerFailure(422, "unprocessable request");
        const { opts, chatCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [{ fail: unprocessable }],
            extra: { ...cold.extra, logger },
        });

        const result = await runLoop(
            agent,
            [user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 40_000)],
            makeSession(),
            opts,
        );

        expect(result.finish.reason).toBe("stop");
        expect(textsOf(chatCalls[0]).at(-1)).toBe("new question");
        expect(textsOf(chatCalls[0])[0]).toStartWith("later");
        const passRecords = logger.records.filter((record) => record.msg.includes("pass"));
        expect(passRecords).toHaveLength(1);
        expect(passRecords[0]).toMatchObject({ level: "error", fields: { reason: "the request failed" } });
        const errText = passRecords[0]?.fields["err"];
        expect(typeof errText === "string" ? errText : "").toContain("unprocessable request");
    });

    it("fails the turn when an observer request fails with an error that is not of the provider", async () => {
        const { opts, chatCalls, observerCalls } = loopOptions({
            ...cold,
            chat: [reply([text("answer")])],
            observer: [reply([text("- [high] NEW")])],
            middleware: [credentialGuard(() => undefined)],
        });

        const run = runLoop(agent, [user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 40_000)], makeSession(), opts);

        await expect(run).rejects.toBeInstanceOf(TurnCredentialMissingError);
        expect(observerCalls).toHaveLength(0);
        expect(chatCalls).toHaveLength(0);
    });

    it("does not run the reflector for a small log", async () => {
        const { opts, observerCalls } = loopOptions({ ...cold, chat: [reply([text("answer")])], observer: [reply([text("- [high] NEW")])] });

        await runLoop(agent, [user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 40_000)], makeSession(), opts);

        expect(observerCalls).toHaveLength(1);
    });
});

describe("runLoop — an observer model that the endpoint does not serve", () => {
    const notServed = { fail: providerFailure(404, "model not found") };
    const overCap = (id: string, inputTokens: number) => ({ ...callTools(toolCall(id, "echo", { text: id })), usage: { inputTokens, outputTokens: 10 } });
    const fallbackRecords = (logger: ReturnType<typeof createCapturingLogger>) =>
        logger.records.filter((record) => record.level === "warn" && record.msg.includes("chat model"));

    it("sends the pass to the chat model, logs the fallback one time, and compacts on the chat model at the next pass", async () => {
        const logger = createCapturingLogger();
        const { opts, chatCalls, observerCalls, events } = loopOptions({
            chat: [
                overCap("c1", 900),
                reply([text("- [high] FIRST")]),
                overCap("c2", 100),
                overCap("c3", 900),
                reply([text("- [high] SECOND")]),
                reply([text("done")]),
            ],
            observer: [notServed],
            chatModelId: "pinned-chat",
            extra: { logger },
        });

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(result.finish.reason).toBe("stop");
        expect(observerCalls).toHaveLength(1);
        expect(systemOf(chatCalls[1])).toContain("# Observer");
        expect(systemOf(chatCalls[4])).toContain("# Observer");
        expect(textsOf(chatCalls[5])[0]).toContain("- [high] SECOND");
        expect(compactionParts(events).map((part) => part.status)).toEqual(["running", "done", "running", "done"]);
        expect(fallbackRecords(logger)).toHaveLength(1);
        expect(fallbackRecords(logger)[0]?.fields).toMatchObject({ observerModel: "small-model", chatModel: "pinned-chat" });
    });

    it("sends the pass to the chat model when the provider error wraps the 404", async () => {
        const wrapped = new Error("outer", { cause: new Error("middle", { cause: new Error("inner", { cause: providerFailure(404, "model not found") }) }) });
        const { opts, chatCalls, observerCalls, events } = loopOptions({
            chat: [overCap("c1", 900), reply([text("- [high] FIRST")]), reply([text("done")])],
            observer: [{ fail: wrapped }],
        });

        await runLoop(agent, [user("go")], makeSession(), opts);

        expect(observerCalls).toHaveLength(1);
        expect(systemOf(chatCalls[1])).toContain("# Observer");
        expect(compactionParts(events).map((part) => part.status)).toEqual(["running", "done"]);
    });

    it("sends a reflector request that the endpoint does not serve to the chat model", async () => {
        const big = `- [low] ${words(41_000)}`;
        const marker = observationMarkerMessage(big, { kind: "observation", id: "o1", tokensBefore: 1, durationMs: 1 });
        const { opts, chatCalls, observerCalls } = loopOptions({
            hardCap: 180_000,
            cold: true,
            chat: [reply([text("- [high] CONDENSED")]), reply([text("answer")])],
            observer: [reply([text("- [high] NEW")]), notServed],
            extra: { turnInput: [user("new question")] },
        });

        await runLoop(
            agent,
            [marker, user(`later ${words(35_000)}`), withRequestInputTokens({ role: "assistant", content: "ok" }, 50_000)],
            makeSession(),
            opts,
        );

        expect(observerCalls).toHaveLength(2);
        expect(systemOf(chatCalls[0])).toContain("# Reflector");
        expect(textsOf(chatCalls[1])[0]).toBe("[Observation Log]\n- [high] CONDENSED");
    });

    it("fails the pass and stops the compaction of the run when the chat model fails the request too", async () => {
        const { opts, chatCalls, observerCalls, events } = loopOptions({
            chat: [overCap("c1", 900), { fail: providerFailure(422, "unprocessable request") }, overCap("c2", 900), reply([text("done")])],
            observer: [notServed],
        });

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(result.finish.reason).toBe("stop");
        expect(observerCalls).toHaveLength(1);
        expect(chatCalls).toHaveLength(4);
        expect(compactionParts(events).map((part) => part.status)).toEqual(["running", "failed"]);
    });

    it("keeps the stop of a pass for a failure that is not a 404", async () => {
        const { opts, chatCalls, observerCalls, events } = loopOptions({
            chat: [overCap("c1", 900), overCap("c2", 900), reply([text("done")])],
            observer: [{ fail: providerFailure(422, "unprocessable request") }],
        });

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(result.finish.reason).toBe("stop");
        expect(observerCalls).toHaveLength(1);
        expect(chatCalls).toHaveLength(3);
        expect(compactionParts(events).map((part) => part.status)).toEqual(["running", "failed"]);
    });

    it("keeps the refusal of a recorded 413 that an older harness wrote with no status field", async () => {
        const logger = createCapturingLogger();
        // The value of a failed step that an older harness recorded: the status is only on the cause.
        const recorded = { type: "provider", retryable: false, message: "Provider call failed (HTTP 413)", cause: { statusCode: 413 } };
        const { opts, chatCalls, observerCalls } = loopOptions({
            chat: [overCap("c1", 900), reply([text("done")])],
            observer: [{ fail: recorded }],
            extra: { logger },
        });

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(result.finish.reason).toBe("stop");
        expect(observerCalls).toHaveLength(1);
        expect(chatCalls).toHaveLength(2);
        const passRecords = logger.records.filter((record) => record.level === "error" && record.msg.includes("pass"));
        expect(passRecords).toHaveLength(1);
        expect(passRecords[0]?.fields).toMatchObject({ status: 413 });
    });

    it("fails the pass on a 404 when the observer is the chat provider", async () => {
        const { opts, chatCalls, events } = loopOptions({ chat: [overCap("c1", 900), notServed, reply([text("done")])], observer: [] });
        const policy = opts.compaction;
        if (policy === undefined) throw new Error("the setup gives a policy");

        const result = await runLoop(agent, [user("go")], makeSession(), {
            ...opts,
            compaction: { ...policy, observer: { provider: opts.provider, model: "scripted-model" } },
        });

        expect(result.finish.reason).toBe("stop");
        expect(chatCalls).toHaveLength(3);
        expect(compactionParts(events).map((part) => part.status)).toEqual(["running", "failed"]);
    });

    it("sends the fallback to the model that serves the chat after a move of the route", async () => {
        const hop = {
            anthropic: {
                iterations: [
                    { type: "message", model: "large-1" },
                    { type: "fallback_message", model: "large-2" },
                ],
            },
        };
        const first = scriptedModel([{ ...overCap("c1", 900), providerMetadata: hop }], { modelId: "large-1" });
        const second = scriptedModel([reply([text("- [high] ON LARGE-2")]), reply([text("done")])], { modelId: "large-2" });
        const withModel = (modelId: string): ChatProvider => (modelId === "large-2" ? second.provider : first.provider);
        const logger = createCapturingLogger();
        const { opts, observerCalls } = loopOptions({ chat: [], observer: [notServed], extra: { logger } });

        const result = await runLoop(agent, [user("go")], makeSession(), { ...opts, provider: { ...first.provider, withModel } });

        expect(result.finish.reason).toBe("stop");
        expect(observerCalls).toHaveLength(1);
        expect(first.calls).toHaveLength(1);
        expect(systemOf(second.calls[0])).toContain("# Observer");
        expect(textsOf(second.calls[1])[0]).toContain("- [high] ON LARGE-2");
        expect(fallbackRecords(logger)[0]?.fields).toMatchObject({ chatModel: "large-2" });
    });

    describe("in a turn that started before the fallback", () => {
        const original = {
            isInWorkflow: DBOS.isInWorkflow.bind(DBOS),
            isInStep: DBOS.isInStep.bind(DBOS),
            patch: DBOS.patch.bind(DBOS),
            randomUUID: DBOS.randomUUID.bind(DBOS),
            runStep: DBOS.runStep.bind(DBOS),
        };

        afterEach(() => {
            for (const [name, fn] of Object.entries(original)) Reflect.set(DBOS, name, fn);
        });

        it("fails the pass on a 404, as the recorded operations of its first run did", async () => {
            // The body runs as a workflow body whose record holds no patch of the fallback, and each step runs inline.
            Reflect.set(DBOS, "isInWorkflow", () => true);
            Reflect.set(DBOS, "isInStep", () => false);
            Reflect.set(DBOS, "randomUUID", () => Promise.resolve("pass-1"));
            Reflect.set(DBOS, "runStep", (fn: () => Promise<unknown>) => fn());
            Reflect.set(DBOS, "patch", (name: string) => Promise.resolve(name !== "observer-chat-fallback"));
            const { opts, chatCalls, observerCalls, events } = loopOptions({ chat: [overCap("c1", 900), reply([text("done")])], observer: [notServed] });

            const result = await runLoop(agent, [user("go")], makeSession(), opts);

            expect(result.finish.reason).toBe("stop");
            expect(observerCalls).toHaveLength(1);
            expect(chatCalls).toHaveLength(2);
            expect(compactionParts(events).map((part) => part.status)).toEqual(["running", "failed"]);
        });
    });
});
