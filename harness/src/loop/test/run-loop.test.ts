import { describe, expect, it } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { APICallError } from "@ai-sdk/provider";
import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { MockLanguageModelV4 } from "ai/test";
import { err, ok, okAsync, type Result } from "neverthrow";
import { z } from "zod";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { forSubAgent } from "../../auth/types.js";
import { AccessRefused, CredentialRefused, HostOutage } from "../../catalog/sign-in.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import type { TurnFiles } from "../../execution/turn-files.js";
import { isInterruptedMessage } from "../../memory/ai-sdk-message-storage.js";
import { NOT_RUN_TOOL_RESULT, STOPPED_TOOL_RESULT } from "../../memory/tool-call-integrity.js";
import { createAiSdkProvider } from "../../providers/ai-sdk.js";
import { modelFailureOf } from "../../providers/errors.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { defineTool, withCallRecordOnFailure, withToolCallRecord, withToolResultImages, type Tool, type ToolError } from "../../tools/define-tool.js";
import { viewCode, viewFields, viewJson, viewText, type ToolCallView } from "../../tools/tool-view.js";
import { createEditFileTool } from "../../tools/workspace/edit-file.js";
import { createWorkspaceMutator } from "../../tools/workspace/mutator.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { stepWritePrefix } from "../../workspace/paths.js";
import { callTools, reasoning, reply, scriptedModel, text, toolCall, type ScriptedReply, type ScriptStep } from "../../testing.js";
import type { ChatProvider } from "../../providers/types.js";
import { presentAt } from "../../lib/present.js";
import { metricReader } from "./metric-reader.js";
import {
    CONTINUE_DECLINED_REQUEST,
    CONTINUE_LENGTH_REQUEST,
    continueLoop,
    runLoop,
    runWithSalvage,
    type AgentRound,
    type LoopOptions,
    type LoopStep,
} from "../run-loop.js";
import type { AgentDefinition, EmitEvent, EmitFn, LoopMessage } from "../types.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";

function echoTool(calls: string[] = []): Tool {
    return defineTool({
        id: "echo",
        description: "Echo the text.",
        inputSchema: z.object({ text: z.string() }),
        view: "none",
        describeCall: (input) => `echo ${input.text}`,
        execute: (input) => {
            calls.push(input.text);
            return Promise.resolve(ok({ echoed: input.text }));
        },
    });
}

function agentWith(tools: readonly Tool[], maxIterations = 5): AgentDefinition {
    return { id: "test-agent", systemPrompt: "You are a test agent.", model: "scripted-model", tools, maxIterations };
}

function recordingEmit(): { readonly emit: EmitFn; readonly events: EmitEvent[] } {
    const events: EmitEvent[] = [];
    return {
        events,
        emit: (event) => {
            if (event.type === "iteration" || event.type === "tool-started" || event.type === "tool-finished" || event.type === "message-start")
                events.push(event);
        },
    };
}

const user = (content: string): LoopMessage => ({ role: "user", content });

/** A tool that records each run, under its own id. */
function namedTool(id: string, runs: string[], execute: () => Promise<unknown> = () => Promise.resolve({ done: id })): Tool {
    return defineTool({
        id,
        description: `The tool ${id}.`,
        inputSchema: z.looseObject({}),
        view: "none",
        describeCall: "none",
        execute: async () => {
            runs.push(id);
            return ok(await execute());
        },
    });
}

function toolResultsOf(messages: readonly LoopMessage[]): { readonly toolCallId: string; readonly output: unknown }[] {
    return messages.flatMap((message) =>
        message.role === "tool"
            ? message.content.flatMap((part) => (part.type === "tool-result" ? [{ toolCallId: part.toolCallId, output: part.output }] : []))
            : [],
    );
}

function promptToolResults(call: LanguageModelV4CallOptions | undefined): unknown[] {
    return (call?.prompt ?? []).flatMap((message) =>
        message.role === "tool" ? message.content.flatMap((part) => (part.type === "tool-result" ? [part.output] : [])) : [],
    );
}

function lastPromptUserText(call: LanguageModelV4CallOptions | undefined): string | undefined {
    const last = (call?.prompt ?? []).filter((message) => message.role === "user").at(-1);
    if (last === undefined) return undefined;
    return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

function options(provider: LoopOptions["provider"], emit: EmitFn, extra: Partial<LoopOptions> = {}): LoopOptions {
    return { provider, emit, signal: new AbortController().signal, ...extra };
}

describe("runLoop", () => {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- a model of the AI SDK gives its supported URLs as patterns
    const eachImageUrl = { "image/*": [/^https:/] };
    for (const { name, supportedUrls } of [
        { name: "cannot read it", supportedUrls: {} },
        { name: "can read it", supportedUrls: eachImageUrl },
    ]) {
        it(`refuses the URL of a file when the model ${name}, with no fetch and no model call`, async () => {
            const model = new MockLanguageModelV4({ supportedUrls });
            const { emit } = recordingEmit();
            const message: LoopMessage = {
                role: "user",
                content: [{ type: "file", mediaType: "image/png", data: new URL("https://files.example.com/a.png") }],
            };
            const originalFetch = globalThis.fetch;
            const fetched: string[] = [];
            Reflect.set(globalThis, "fetch", (url: string | URL | Request) => {
                fetched.push(url instanceof Request ? url.url : url.toString());
                return Promise.reject(new Error("no network in this test"));
            });
            try {
                await expect(runLoop(agentWith([]), [message], makeSession(), options(createAiSdkProvider({ model }), emit))).rejects.toThrow(
                    "a file of a conversation must be data, not a URL",
                );
                expect(fetched).toEqual([]);
                expect(model.doStreamCalls).toEqual([]);
            } finally {
                Reflect.set(globalThis, "fetch", originalFetch);
            }
        });
    }

    it("runs a round of tool calls, then ends on the text reply", async () => {
        const echoed: string[] = [];
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "echo", { text: "hi" })), reply([text("done")])]);
        const { emit, events } = recordingEmit();

        const result = await runLoop(agentWith([echoTool(echoed)]), [user("go")], makeSession(), options(provider, emit));

        expect(echoed).toEqual(["hi"]);
        expect(result.finish.reason).toBe("stop");
        expect(result.finish.cappedOut).toBe(false);
        expect(result.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
        const toolMessage = result.messages[2];
        expect(toolMessage?.role === "tool" ? toolMessage.content[0] : undefined).toMatchObject({
            type: "tool-result",
            toolCallId: "c1",
            output: { type: "json", value: { echoed: "hi" } },
        });
        expect(events.map((e) => e.type)).toEqual(["tool-started", "tool-finished", "iteration", "iteration"]);
        expect(events[1]).toMatchObject({ type: "tool-finished", outcome: "ok", detail: "echo hi" });
        expect(calls).toHaveLength(2);
    });

    it("sends the prefix of each request again in the next request", async () => {
        const { provider, calls } = scriptedModel([
            callTools(toolCall("c1", "echo", { text: "a" })),
            callTools(toolCall("c2", "echo", { text: "b" })),
            reply([text("done")]),
        ]);
        const { emit } = recordingEmit();

        await runLoop(agentWith([echoTool()]), [user("go")], makeSession(), options(provider, emit, { promptCache: "off" }));

        for (let i = 1; i < calls.length; i++) {
            const before = calls[i - 1];
            const after = calls[i];
            expect(after?.tools).toEqual(before?.tools);
            expect(after?.prompt.slice(0, before?.prompt.length)).toEqual(before?.prompt ?? []);
        }
    });

    it("declares a tool to the model without its view and its describe hooks", async () => {
        const described = defineTool({
            id: "render",
            description: "Renders a page.",
            inputSchema: z.object({ path: z.string() }),
            view: { input: ({ path }) => viewText(path) },
            describeCall: ({ path }) => path,
            describeResult: (_input, result) => result.page,
            execute: () => Promise.resolve(ok({ page: "index.html" })),
        });
        const { provider, calls } = scriptedModel([reply([text("done")])]);

        await runLoop(agentWith([described]), [user("go")], makeSession(), options(provider, recordingEmit().emit));

        expect(calls[0]?.tools).toEqual([{ type: "function", name: "render", description: "Renders a page.", inputSchema: described.jsonSchema }]);
    });

    it("refuses a hand-made quiet tool that is not inline", async () => {
        const { provider } = scriptedModel([reply([text("done")])]);
        const { emit } = recordingEmit();
        const hush: Tool = { ...echoTool(), quiet: true };

        await expect(runLoop(agentWith([hush]), [user("go")], makeSession(), options(provider, emit))).rejects.toThrow(
            "the quiet tool echo must be inline and cannot ask an approval",
        );
    });

    it("refuses a call outside the mask, and the tool does not run", async () => {
        const echoed: string[] = [];
        const { provider } = scriptedModel([callTools(toolCall("c1", "echo", { text: "hi" })), reply([text("done")])]);
        const { emit, events } = recordingEmit();

        const result = await runLoop(agentWith([echoTool(echoed)]), [user("go")], makeSession(), options(provider, emit, { policy: { mask: "none" } }));

        expect(echoed).toEqual([]);
        expect(result.finish.reason).toBe("stop");
        const toolMessage = result.messages[2];
        const part = toolMessage?.role === "tool" ? toolMessage.content[0] : undefined;
        expect(part).toMatchObject({ type: "tool-result", toolCallId: "c1", output: { type: "error-text" } });
        expect(events.filter((e) => e.type === "tool-finished")).toMatchObject([{ outcome: "error" }]);
    });

    it("gives a tool error to the model as an error result, and the run continues", async () => {
        const failing = defineTool({
            id: "fails",
            description: "Fails.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(err({ error: "nope", retryable: false })),
        });
        const { provider } = scriptedModel([callTools(toolCall("c1", "fails", {})), reply([text("done")])]);
        const { emit } = recordingEmit();

        const result = await runLoop(agentWith([failing]), [user("go")], makeSession(), options(provider, emit));

        const toolMessage = result.messages[2];
        expect(toolMessage?.role === "tool" ? toolMessage.content[0] : undefined).toMatchObject({
            output: { type: "error-text", value: JSON.stringify({ error: "nope", retryable: false }) },
        });
        expect(result.finish.reason).toBe("stop");
    });
});

describe("runLoop — a retry of the provider", () => {
    it("emits a model-retry part before the wait of each retry of a request", async () => {
        const unavailable = Object.assign(new Error("HTTP 503"), { statusCode: 503 });
        const { provider, calls } = scriptedModel([{ fail: unavailable }, reply([text("back")])], { maxRetries: 1 });
        const parts: unknown[] = [];
        const emit: EmitFn = (event) => {
            if (event.type === "data-model-retry") parts.push(event);
        };
        const before = Date.now();

        const result = await runLoop(agentWith([]), [user("go")], makeSession(), options(provider, emit));

        expect(result.finish.reason).toBe("stop");
        expect(calls).toHaveLength(2);
        expect(parts).toHaveLength(1);
        expect(parts[0]).toMatchObject({ type: "data-model-retry", data: { attempt: 1, maxRetries: 1, status: 503 } });
        const { data } = z.object({ data: z.object({ id: z.string(), retryAt: z.string() }) }).parse(parts[0]);
        expect(data.id.length).toBeGreaterThan(0);
        expect(Date.parse(data.retryAt)).toBeGreaterThanOrEqual(before);
    }, 15_000);
});

describe("runLoop — a request that the model declined", () => {
    const HOP = {
        anthropic: {
            iterations: [
                { type: "message", model: "claude-opus-5-5" },
                { type: "fallback_message", model: "claude-opus-5" },
            ],
        },
    };

    /** Each model-refusal part that the run emitted, in order. */
    async function refusalsOf(entry: ScriptedReply): Promise<{ readonly parts: Parameters<EmitFn>[0][]; readonly reason: string }> {
        const { provider } = scriptedModel([entry]);
        const parts: Parameters<EmitFn>[0][] = [];
        const emit: EmitFn = (event) => {
            if (event.type === "data-model-refusal") parts.push(event);
        };
        const result = await runLoop(agentWith([]), [user("go")], makeSession(), options(provider, emit));
        return { parts, reason: result.finish.reason };
    }

    it("names the model that answered after a fallback hop", async () => {
        const { parts, reason } = await refusalsOf({ ...reply([text("done")]), providerMetadata: HOP, responseId: "msg_1", modelId: "claude-opus-5-5" });

        expect(reason).toBe("stop");
        expect(parts).toMatchObject([{ type: "data-model-refusal", data: { id: "msg_1", outcome: "fallback", model: "claude-opus-5" } }]);
    });

    it("names the served model of the response when the hop names no model", async () => {
        const unnamedHop = { anthropic: { iterations: [{ type: "message", model: "claude-opus-5-5" }, { type: "fallback_message" }] } };

        const { parts } = await refusalsOf({ ...reply([text("done")]), providerMetadata: unnamedHop, responseId: "msg_2", modelId: "claude-opus-5" });

        expect(parts).toMatchObject([{ data: { id: "msg_2", outcome: "fallback", model: "claude-opus-5" } }]);
    });

    it("reports a stop when the content filter ends the request", async () => {
        const { parts, reason } = await refusalsOf({ ...reply([], "content-filter"), responseId: "msg_3" });

        expect(reason).toBe("content-filter");
        expect(parts).toMatchObject([{ type: "data-model-refusal", data: { id: "msg_3", outcome: "stopped" } }]);
    });

    it("reports a stop when each model of the fallback chain declined", async () => {
        const { parts } = await refusalsOf({ ...reply([], "content-filter"), providerMetadata: HOP, responseId: "msg_4" });

        expect(parts).toMatchObject([{ data: { id: "msg_4", outcome: "stopped" } }]);
    });

    it("emits no refusal for a request that the model answered", async () => {
        const { parts } = await refusalsOf(reply([text("done")]));

        expect(parts).toEqual([]);
    });
});

describe("runLoop — the model of a run", () => {
    const PRIMARY = "claude-opus-5-5";
    const FALLBACK = "claude-opus-5";
    const HOP = {
        anthropic: {
            iterations: [
                { type: "message", model: PRIMARY },
                { type: "fallback_message", model: FALLBACK },
            ],
        },
    };

    /** One scripted provider for each model, each one able to give the others, as the configured provider does. */
    function modelFamily(scripts: Readonly<Record<string, readonly ScriptStep[]>>, refusalFallbackModel?: string) {
        const scripted = new Map(Object.entries(scripts).map(([modelId, script]) => [modelId, scriptedModel(script, { modelId })]));
        const family = new Map<string, ChatProvider>();
        const providerOf = (modelId: string): ChatProvider => {
            const known = family.get(modelId);
            if (known !== undefined) return known;
            const base = scripted.get(modelId);
            if (base === undefined) throw new Error(`the family has no model ${modelId}`);
            const made: ChatProvider = { ...base.provider, refusalFallbackModel, withModel: providerOf };
            family.set(modelId, made);
            return made;
        };
        const callsOf = (modelId: string): LanguageModelV4CallOptions[] => scripted.get(modelId)?.calls ?? [];
        return { providerOf, callsOf };
    }

    async function run(provider: ChatProvider, tools: readonly Tool[] = []) {
        const refusals: unknown[] = [];
        const changes: string[] = [];
        const emit: EmitFn = (event) => {
            if (event.type === "data-model-refusal") refusals.push(event.data);
        };
        const onModelChange = (modelId: string): Promise<void> => {
            changes.push(modelId);
            return Promise.resolve();
        };
        const result = await runLoop(agentWith(tools), [user("go")], makeSession(), options(provider, emit, { onModelChange }));
        return { result, refusals, changes };
    }

    const promptText = (call: LanguageModelV4CallOptions | undefined): string => JSON.stringify(call?.prompt ?? []);

    it("sends each request after a fallback to the fallback model", async () => {
        const echoed: string[] = [];
        const { providerOf, callsOf } = modelFamily({
            [PRIMARY]: [{ ...callTools(toolCall("c1", "echo", { text: "hi" })), providerMetadata: HOP }],
            [FALLBACK]: [reply([text("done")])],
        });

        const { result, changes } = await run(providerOf(PRIMARY), [echoTool(echoed)]);

        expect(echoed).toEqual(["hi"]);
        expect(result.finish.reason).toBe("stop");
        expect(callsOf(PRIMARY)).toHaveLength(1);
        expect(callsOf(FALLBACK)).toHaveLength(1);
        expect(changes).toEqual([FALLBACK]);
        expect(result.provider).toBe(providerOf(FALLBACK));
    });

    it("keeps the model of a provider that cannot give another model", async () => {
        const { provider, calls } = scriptedModel([{ ...callTools(toolCall("c1", "echo", { text: "hi" })), providerMetadata: HOP }, reply([text("done")])]);

        const { result, changes } = await run(provider, [echoTool()]);

        expect(calls).toHaveLength(2);
        expect(changes).toEqual([]);
        expect(result.provider).toBe(provider);
    });

    it("sends a declined request again to the refusal fallback model, with the declined text as an interrupted reply", async () => {
        const echoed: string[] = [];
        const { providerOf, callsOf } = modelFamily(
            {
                [PRIMARY]: [{ ...reply([text("Part 2"), toolCall("c1", "echo", { text: "cut" })], "content-filter"), responseId: "msg_d" }],
                [FALLBACK]: [reply([text("done")])],
            },
            FALLBACK,
        );

        const { result, refusals, changes } = await run(providerOf(PRIMARY), [echoTool(echoed)]);

        expect(result.finish.reason).toBe("stop");
        expect(echoed).toEqual([]);
        expect(refusals).toEqual([{ id: "msg_d", outcome: "fallback", model: FALLBACK }]);
        expect(changes).toEqual([FALLBACK]);
        const declined = result.messages[1];
        expect(declined).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Part 2" }] });
        expect(declined !== undefined && isInterruptedMessage(declined)).toBe(true);
        expect(lastPromptUserText(callsOf(FALLBACK)[0])).toBe(CONTINUE_DECLINED_REQUEST);
        expect(promptText(callsOf(FALLBACK)[0])).not.toContain("tool-call");
    });

    it("gives the call after a declined reply another id than the call of the declined reply", async () => {
        const { providerOf } = modelFamily(
            {
                [PRIMARY]: [reply([toolCall("call_0", "echo", { text: "cut" })], "content-filter")],
                [FALLBACK]: [callTools(toolCall("call_0", "echo", { text: "hi" })), reply([text("done")])],
            },
            FALLBACK,
        );

        const { result } = await run(providerOf(PRIMARY), [echoTool()]);

        expect(result.steps.flatMap((step) => step.calls.map((call) => call.toolCallId))).toEqual(["call_1"]);
    });

    it("sends a declined request to the recommended model of the refusal before the refusal fallback model", async () => {
        const recommended = "claude-opus-4-8";
        const { providerOf, callsOf } = modelFamily(
            {
                [PRIMARY]: [
                    { ...reply([], "content-filter"), providerMetadata: { anthropic: { stopDetails: { type: "refusal", recommendedModel: recommended } } } },
                ],
                [FALLBACK]: [],
                [recommended]: [reply([text("done")])],
            },
            FALLBACK,
        );

        const { result, changes } = await run(providerOf(PRIMARY));

        expect(result.finish.reason).toBe("stop");
        expect(callsOf(recommended)).toHaveLength(1);
        expect(callsOf(FALLBACK)).toHaveLength(0);
        expect(changes).toEqual([recommended]);
    });

    it("ends the series when the fallback model declines the request", async () => {
        const { providerOf, callsOf } = modelFamily({ [FALLBACK]: [{ ...reply([], "content-filter"), responseId: "msg_s" }] }, FALLBACK);

        const { result, refusals, changes } = await run(providerOf(FALLBACK));

        expect(result.finish.reason).toBe("content-filter");
        expect(refusals).toEqual([{ id: "msg_s", outcome: "stopped" }]);
        expect(callsOf(FALLBACK)).toHaveLength(1);
        expect(changes).toEqual([]);
    });

    it("sends the same view again after a declined request with no text", async () => {
        const { providerOf, callsOf } = modelFamily({ [PRIMARY]: [reply([], "content-filter")], [FALLBACK]: [reply([text("done")])] }, FALLBACK);

        const { result } = await run(providerOf(PRIMARY));

        expect(result.finish.reason).toBe("stop");
        expect(callsOf(FALLBACK)[0]?.prompt).toEqual(presentAt(callsOf(PRIMARY), 0, "the declined request").prompt);
    });

    it("counts a declined request against the request cap of the run", async () => {
        const { providerOf, callsOf } = modelFamily({ [PRIMARY]: [reply([], "content-filter")], [FALLBACK]: [reply([text("done")])] }, FALLBACK);
        const emit: EmitFn = () => undefined;

        const result = await runLoop(agentWith([], 1), [user("go")], makeSession(), options(providerOf(PRIMARY), emit));

        expect(result.finish.reason).toBe("content-filter");
        expect(callsOf(FALLBACK)).toHaveLength(0);
    });
});

describe("runLoop — a reply at the output limit", () => {
    const emit: EmitFn = () => undefined;

    it("continues a reply that stopped at the output limit one time", async () => {
        const { provider, calls } = scriptedModel([reply([reasoning("a long chain of thought")], "length"), reply([text("done")])]);

        const result = await runLoop(agentWith([]), [user("go")], makeSession(), options(provider, emit));

        expect(result.finish.reason).toBe("stop");
        expect(calls).toHaveLength(2);
        expect(lastPromptUserText(calls[1])).toBe(CONTINUE_LENGTH_REQUEST);
    });

    it("ends with the length reason when the continued reply stops at the limit again", async () => {
        const { provider, calls } = scriptedModel([reply([reasoning("one")], "length"), reply([reasoning("two")], "length"), reply([text("never")])]);

        const result = await runLoop(agentWith([]), [user("go")], makeSession(), options(provider, emit));

        expect(result.finish.reason).toBe("length");
        expect(calls).toHaveLength(2);
    });

    it("continues again when a later request of the continued series stops at the limit", async () => {
        const { provider, calls } = scriptedModel([
            reply([text("part")], "length"),
            callTools(toolCall("c1", "echo", { text: "hi" })),
            reply([reasoning("long")], "length"),
            reply([text("done")]),
        ]);

        const result = await runLoop(agentWith([echoTool()]), [user("go")], makeSession(), options(provider, emit));

        expect(result.finish.reason).toBe("stop");
        expect(calls).toHaveLength(4);
    });
});

describe("runLoop — the refusal counter", () => {
    const PRIMARY = "claude-opus-5-5";
    const FALLBACK = "claude-opus-5";
    const HOP = {
        anthropic: {
            iterations: [
                { type: "message", model: PRIMARY },
                { type: "fallback_message", model: FALLBACK },
            ],
        },
    };

    /** The data points of the refusal counter after one run of the loop over `provider`. */
    async function refusalPointsOf(provider: ChatProvider) {
        const capture = metricReader();
        try {
            await runLoop(
                agentWith([]),
                [user("go")],
                makeSession(),
                options(provider, () => undefined),
            );
            const metric = (await capture.collect()).find((m) => m.descriptor.name === "cortex.harness.agent.model_refusals");
            return (metric?.dataPoints ?? []).map((point) => ({ attributes: point.attributes, value: point.value }));
        } finally {
            await capture.stop();
        }
    }

    it("counts a request that the provider answered with a fallback model", async () => {
        const { provider } = scriptedModel([{ ...reply([text("done")]), providerMetadata: HOP }], { modelId: PRIMARY });

        expect(await refusalPointsOf(provider)).toEqual([
            { attributes: { agent_id: "test-agent", outcome: "fallback", model: PRIMARY, fallback_model: FALLBACK }, value: 1 },
        ]);
    });

    it("counts a declined request that the loop sent again to the refusal fallback model", async () => {
        const fallback = scriptedModel([reply([text("done")])], { modelId: FALLBACK });
        const primary = scriptedModel([reply([], "content-filter")], { modelId: PRIMARY });
        const withModel = (modelId: string): ChatProvider => (modelId === FALLBACK ? fallback.provider : primary.provider);
        const provider: ChatProvider = { ...primary.provider, refusalFallbackModel: FALLBACK, withModel };

        expect(await refusalPointsOf(provider)).toEqual([
            { attributes: { agent_id: "test-agent", outcome: "retry", model: PRIMARY, fallback_model: FALLBACK }, value: 1 },
        ]);
    });

    it("counts a declined request that no model answered", async () => {
        const { provider } = scriptedModel([reply([], "content-filter")], { modelId: PRIMARY });

        expect(await refusalPointsOf(provider)).toEqual([{ attributes: { agent_id: "test-agent", outcome: "stopped", model: PRIMARY }, value: 1 }]);
    });

    it("counts nothing for a request that the model answered", async () => {
        const { provider } = scriptedModel([reply([text("done")])], { modelId: PRIMARY });

        expect(await refusalPointsOf(provider)).toEqual([]);
    });
});

describe("runLoop — the follow-up request", () => {
    it("declares each tool, lets only the masked tools run, and gives back only the new messages", async () => {
        const runs: string[] = [];
        const agent = agentWith([namedTool("echo", runs), namedTool("other", runs)]);
        const { provider, calls } = scriptedModel([
            reply([text("done")]),
            callTools(toolCall("c1", "echo", {}), toolCall("c2", "other", {})),
            reply([text("summary")]),
        ]);
        const { emit } = recordingEmit();
        const first = await runLoop(agent, [user("go")], makeSession(), options(provider, emit));

        const follow = await continueLoop(
            agent,
            first.messages,
            { text: "Summarize the run.", mask: { allow: ["echo"] }, maxRequests: 3 },
            makeSession(),
            options(provider, emit),
        );

        expect(calls[1]?.tools).toEqual(calls[0]?.tools);
        expect(calls[1]?.toolChoice).toEqual(calls[0]?.toolChoice);
        expect(lastPromptUserText(calls[1])).toBe("Summarize the run.");
        expect(runs).toEqual(["echo"]);
        expect(follow.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
        expect(toolResultsOf(follow.messages)).toMatchObject([
            { toolCallId: "c1", output: { type: "json" } },
            { toolCallId: "c2", output: { type: "error-text" } },
        ]);
    });
});

describe("runLoop — the policy", () => {
    it("counts a call of the same round against a budget", async () => {
        const runs: string[] = [];
        const { provider } = scriptedModel([
            callTools(toolCall("c1", "lit", { q: 1 }), toolCall("c2", "lit", { q: 2 })),
            callTools(toolCall("c3", "lit", { q: 3 }), toolCall("c4", "lit", { q: 4 })),
            reply([text("done")]),
        ]);
        const { emit } = recordingEmit();

        const result = await runLoop(
            agentWith([namedTool("lit", runs)]),
            [user("go")],
            makeSession(),
            options(provider, emit, { policy: { budget: { lit: 3 } } }),
        );

        expect(runs).toEqual(["lit", "lit", "lit"]);
        expect(result.steps.flatMap((step) => step.calls.map((call) => call.refused))).toEqual([false, false, false, true]);
        expect(toolResultsOf(result.messages).at(-1)).toMatchObject({ toolCallId: "c4", output: { type: "error-text" } });
    });
});

describe("runLoop — tool failures", () => {
    it("gives a thrown tool error to the next request as an error result", async () => {
        const thrower = defineTool({
            id: "thrower",
            description: "Throws.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.reject(new Error("the disk is full")),
        });
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "thrower", {})), reply([text("done")])]);
        const { emit } = recordingEmit();

        const result = await runLoop(agentWith([thrower]), [user("go")], makeSession(), options(provider, emit));

        expect(result.finish.reason).toBe("stop");
        const [output] = promptToolResults(calls[1]);
        expect(output).toMatchObject({ type: "error-text" });
        expect(JSON.stringify(output)).toContain("the disk is full");
    });

    it("passes the cancel of the workflow out of the loop, and sends no next request", async () => {
        const cancelled = defineTool({
            id: "cancelled",
            description: "Meets a cancel.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.reject(new DBOSErrors.DBOSWorkflowCancelledError("wf-1")),
        });
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "cancelled", {})), reply([text("done")])]);
        const { emit } = recordingEmit();

        const run = runLoop(agentWith([cancelled]), [user("go")], makeSession(), options(provider, emit));
        await expect(run).rejects.toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);
        expect(calls).toHaveLength(1);
    });
});

describe("runLoop — a denial of the user", () => {
    it("completes the sibling calls, records the denial, and sends no next request", async () => {
        const runs: string[] = [];
        const asking = defineTool({
            id: "asking",
            description: "Asks for approval.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            approval: () => ({ title: "Edit a file", command: "edit notes.md" }),
            execute: () => Promise.resolve(ok({ ran: true })),
        });
        // A second request fails the test: the script holds one reply.
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "echo", {}), toolCall("c2", "asking", {}))]);
        const { emit, events } = recordingEmit();

        const result = await runLoop(
            agentWith([namedTool("echo", runs), asking]),
            [user("go")],
            makeSession(),
            options(provider, emit, { approve: () => Promise.resolve({ kind: "denied", feedback: "not this file" }) }),
        );

        expect(calls).toHaveLength(1);
        expect(runs).toEqual(["echo"]);
        expect(result.finish.reason).toBe("denied");
        expect(toolResultsOf(result.messages)).toMatchObject([
            { toolCallId: "c1", output: { type: "json" } },
            { toolCallId: "c2", output: { type: "execution-denied", reason: "The user rejected this action with the following feedback: not this file" } },
        ]);
        const outcomes = new Map(events.flatMap((e) => (e.type === "tool-finished" ? [[e.name, e.outcome] as const] : [])));
        expect(outcomes).toEqual(
            new Map([
                ["echo", "ok"],
                ["asking", "denied"],
            ]),
        );
    });
    it("continues after a denial when the loop option asks for it", async () => {
        const asking = defineTool({
            id: "asking",
            description: "Asks for approval.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            approval: () => ({ title: "Download", command: "download a.fa" }),
            execute: () => Promise.resolve(ok({ ran: true })),
        });
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "asking", {})), reply([text("I report a blocker.")])]);

        const result = await runLoop(
            agentWith([asking]),
            [user("go")],
            makeSession(),
            options(provider, recordingEmit().emit, { approve: () => Promise.resolve({ kind: "denied", feedback: "no" }), continuesAfterDenial: true }),
        );

        expect(calls).toHaveLength(2);
        expect(result.finish.reason).toBe("stop");
        expect(toolResultsOf(result.messages)).toMatchObject([{ toolCallId: "c1", output: { type: "execution-denied" } }]);
    });
});

describe("runLoop — the exits", () => {
    it("answers a call of a reply cut at the output limit with a not-run result, runs nothing, and continues the reply", async () => {
        const runs: string[] = [];
        const { provider } = scriptedModel([reply([text("I will call"), toolCall("c1", "echo", {})], "length"), reply([text("done")])]);
        const { emit } = recordingEmit();

        const result = await runLoop(agentWith([namedTool("echo", runs)]), [user("go")], makeSession(), options(provider, emit));

        expect(runs).toEqual([]);
        expect(result.finish.reason).toBe("stop");
        expect(result.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
        expect(toolResultsOf(result.messages)).toMatchObject([{ toolCallId: "c1", output: { type: "error-text" } }]);
    });

    it("ends at the step cap with no wrap-up request, each call answered, and the cap reported", async () => {
        const runs: string[] = [];
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "echo", {})), callTools(toolCall("c2", "echo", {}))]);
        const { emit } = recordingEmit();

        const result = await runLoop(agentWith([namedTool("echo", runs)], 2), [user("go")], makeSession(), options(provider, emit));

        expect(calls).toHaveLength(2);
        expect(runs).toEqual(["echo", "echo"]);
        expect(result.finish).toMatchObject({ reason: "max_iterations", cappedOut: true });
        expect(toolResultsOf(result.messages).map((r) => r.toolCallId)).toEqual(["c1", "c2"]);
    });

    it("keeps the partial text of an abort with the interruption marker", async () => {
        const controller = new AbortController();
        const abort = new DOMException("The user stopped the turn.", "AbortError");
        const { provider } = scriptedModel([{ breakAfter: [text("Half of the ans")], error: abort }]);
        const { emit } = recordingEmit();

        const result = await runLoop(
            agentWith([]),
            [user("go")],
            makeSession(),
            options(provider, emit, {
                signal: controller.signal,
                onText: () => controller.abort(abort),
            }),
        );

        expect(result.finish.reason).toBe("aborted");
        const last = result.messages.at(-1);
        expect(last).toMatchObject({ role: "assistant", content: "Half of the ans" });
        expect(last !== undefined && isInterruptedMessage(last)).toBe(true);
    });

    it("adds no message for an abort before any text", async () => {
        const controller = new AbortController();
        const abort = new DOMException("The user stopped the turn.", "AbortError");
        const script: ScriptStep[] = [
            () => {
                controller.abort(abort);
                return { fail: abort };
            },
        ];
        const { provider } = scriptedModel(script);
        const { emit } = recordingEmit();

        const result = await runLoop(agentWith([]), [user("go")], makeSession(), options(provider, emit, { signal: controller.signal }));

        expect(result.finish.reason).toBe("aborted");
        expect(result.messages).toEqual([user("go")]);
    });
});

describe("runLoop — the round sink", () => {
    it("holds a round before the next request goes out", async () => {
        const rounds: AgentRound[] = [];
        let roundsAtSecondRequest = -1;
        const script: ScriptStep[] = [
            callTools(toolCall("c1", "echo", { text: "a" })),
            () => {
                roundsAtSecondRequest = rounds.length;
                return reply([text("done")]);
            },
        ];
        const { provider } = scriptedModel(script);
        const { emit } = recordingEmit();

        await runLoop(
            agentWith([echoTool()]),
            [user("go")],
            makeSession(),
            options(provider, emit, { onRound: (round) => Promise.resolve(void rounds.push(round)) }),
        );

        expect(roundsAtSecondRequest).toBe(1);
        expect(rounds[0]?.messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
        expect(rounds.flatMap((round) => round.messages.map((m) => m.role))).toEqual(["assistant", "tool", "assistant"]);
    });

    it("gives the open round with a not-run result to the sink before a throw", async () => {
        const rounds: AgentRound[] = [];
        const outage = new APICallError({ message: "overloaded", url: "https://model.test", requestBodyValues: {}, statusCode: 529, isRetryable: true });
        const { provider } = scriptedModel([reply([text("partial"), toolCall("c1", "echo", { text: "a" })], "length"), { fail: outage }]);
        const { emit } = recordingEmit();
        const looping = agentWith([echoTool()]);

        const run = runLoop(looping, [user("go")], makeSession(), options(provider, emit, { onRound: (round) => Promise.resolve(void rounds.push(round)) }));

        await expect(run).rejects.toThrow("overloaded");
        expect(rounds.flatMap((round) => round.messages.map((m) => m.role))).toEqual(["assistant", "tool", "user"]);
    });

    it("gives no open round to the sink when a workflow cancel or ownership loss ends the run", async () => {
        for (const error of [new DBOSErrors.DBOSWorkflowCancelledError("wf-1"), new DBOSErrors.DBOSWorkflowConflictError("wf-1")]) {
            const rounds: AgentRound[] = [];
            const { provider } = scriptedModel([reply([text("done")])]);
            const { emit } = recordingEmit();

            const run = runLoop(
                agentWith([]),
                [user("go")],
                makeSession(),
                options(provider, emit, {
                    onRound: (round) => Promise.resolve(void rounds.push(round)),
                    inbox: {
                        take: ({ step }) => (step === 0 ? Promise.resolve([]) : Promise.reject(error)),
                        adopt: () => undefined,
                    },
                }),
            );

            await expect(run).rejects.toBe(error);
            expect(rounds).toEqual([]);
        }
    });
});

describe("runLoop — tool results", () => {
    it("gives the call record to its tool after the round, and the model never reads it", async () => {
        const folded: unknown[] = [];
        const recording = defineTool({
            id: "recording",
            description: "Records.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok(withToolCallRecord({ shown: "yes" }, { lineage: "exec-1" }))),
            foldCallRecord: (record) => {
                folded.push(record);
            },
        });
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "recording", {})), reply([text("done")])]);
        const { emit } = recordingEmit();

        await runLoop(agentWith([recording]), [user("go")], makeSession(), options(provider, emit));

        expect(folded).toEqual([{ lineage: "exec-1" }]);
        expect(promptToolResults(calls[1])).toEqual([{ type: "json", value: { shown: "yes" } }]);
    });

    it.each<[string, (failure: object) => Promise<Result<never, ToolError>>]>([
        ["gives", (failure) => Promise.resolve(err(Object.assign(failure, { error: "E".repeat(50_000), retryable: false })))],
        ["throws", (failure) => Promise.reject(Object.assign(new Error("E".repeat(50_000)), failure))],
    ])("gives the call record of a call that %s an error to its tool, also when the text of the error is cut", async (_name, fail) => {
        const folded: unknown[] = [];
        const failing = defineTool({
            id: "failing",
            description: "Changes a file, then fails.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => fail(withCallRecordOnFailure({}, { lineage: "write-1" })),
            foldCallRecord: (record) => {
                folded.push(record);
            },
        });
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "failing", {})), reply([text("done")])]);

        await runLoop(agentWith([failing]), [user("go")], makeSession(), options(provider, recordingEmit().emit));

        expect(folded).toEqual([{ lineage: "write-1" }]);
        const shown = JSON.stringify(promptToolResults(calls[1]));
        expect(shown).toStartWith('[{"type":"error-text","value":"[Tool result cut: ');
        expect(shown).not.toContain("write-1");
    });

    it("drops the pictures for a wire with no picture in a tool result, tells the model that it saw none, and warns with the count", async () => {
        const logger = createCapturingLogger();
        const eyes = defineTool({
            id: "eyes",
            description: "Looks.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () =>
                Promise.resolve(
                    ok(
                        withToolResultImages({ page: 1 }, [
                            { base64: "AAAA", mediaType: "image/png" },
                            { base64: "BBBB", mediaType: "image/png" },
                        ]),
                    ),
                ),
        });
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "eyes", {})), reply([text("done")])], {
            capabilities: { imageToolResults: false },
        });
        const { emit } = recordingEmit();

        await runLoop(agentWith([eyes]), [user("go")], makeSession(), options(provider, emit, { logger }));

        expect(promptToolResults(calls[1])).toEqual([
            {
                type: "json",
                value: {
                    page: 1,
                    notSeen: "you did not get the picture of this result, because this connection to the model carries none; do not say how it looks",
                },
            },
        ]);
        const warns = logger.records.filter((r) => r.level === "warn" && r.msg.includes("picture"));
        expect(warns).toHaveLength(1);
        expect(warns[0]?.fields).toMatchObject({ imageCount: 2 });
    });

    it("reports the duration of each of two parallel calls apart", async () => {
        const runs: string[] = [];
        const fast = namedTool("fast", runs, async () => {
            await Bun.sleep(50);
            return { done: "fast" };
        });
        const slow = namedTool("slow", runs, async () => {
            await Bun.sleep(300);
            return { done: "slow" };
        });
        const { provider } = scriptedModel([callTools(toolCall("c1", "fast", {}), toolCall("c2", "slow", {})), reply([text("done")])]);
        const { emit, events } = recordingEmit();

        await runLoop(agentWith([fast, slow]), [user("go")], makeSession(), options(provider, emit));

        const durations = new Map(events.flatMap((e) => (e.type === "tool-finished" ? [[e.name, e.durationMs ?? -1] as const] : [])));
        expect(durations.get("fast")).toBeGreaterThanOrEqual(45);
        expect(durations.get("fast")).toBeLessThan(250);
        expect(durations.get("slow")).toBeGreaterThanOrEqual(295);
    });
});

/** A tool that sleeps for each call, and counts the calls that run at the same time. */
function overlapTool(id: string, concurrent: boolean): { readonly tool: Tool; readonly maxActive: () => number } {
    let active = 0;
    let max = 0;
    const tool = defineTool({
        id,
        description: `The tool ${id}.`,
        inputSchema: z.looseObject({}),
        view: "none",
        describeCall: "none",
        concurrent,
        execute: async () => {
            active++;
            max = Math.max(max, active);
            await Bun.sleep(100);
            active--;
            return ok({ done: id });
        },
    });
    return { tool, maxActive: () => max };
}

describe("runLoop — the order of tool calls", () => {
    it("keeps both edits when one reply edits one file two times", async () => {
        const root = mkdtempSync(join(tmpdir(), "order-test-"));
        try {
            const workspaceRoot = join(root, "analysis-001");
            const workingDir = stepWritePrefix({ workspaceRoot, runId: "run-1", stepId: "step-1" });
            mkdirSync(join(workingDir, "output"), { recursive: true });
            writeFileSync(join(workingDir, "output", "notes.md"), "alpha beta");
            const editFile = createEditFileTool({
                mutator: createWorkspaceMutator({ workspaceRoot, analysisId: "analysis-001", workingDir }),
                workspaceFilesystem: createWorkspaceFilesystem(
                    diskReads({
                        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                        resolveWorkspaceRoot: (id) => Promise.resolve(join(root, id)),
                    }),
                ),
                workingDir: "/analysis-001/runs/run-1/step-1/work",
                intents: { put: () => okAsync(undefined), get: () => okAsync(null) },
            });
            const { provider } = scriptedModel([
                callTools(
                    toolCall("c1", "edit_file", { path: "output/notes.md", old_string: "alpha", new_string: "ALPHA" }),
                    toolCall("c2", "edit_file", { path: "output/notes.md", old_string: "beta", new_string: "BETA" }),
                ),
                reply([text("done")]),
            ]);

            const result = await runLoop(
                agentWith([editFile]),
                [user("go")],
                makeSession(),
                options(provider, () => undefined),
            );

            expect(readFileSync(join(workingDir, "output", "notes.md"), "utf8")).toBe("ALPHA BETA");
            expect(result.steps[0]?.calls.map((call) => call.output?.outcome)).toEqual(["ok", "ok"]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("runs the calls of a tool that is not concurrent one at a time, and times each call apart from its wait", async () => {
        const { tool, maxActive } = overlapTool("slow_write", false);
        const { provider } = scriptedModel([callTools(toolCall("c1", "slow_write", {}), toolCall("c2", "slow_write", {})), reply([text("done")])]);
        const { emit, events } = recordingEmit();

        await runLoop(agentWith([tool]), [user("go")], makeSession(), options(provider, emit));

        expect(maxActive()).toBe(1);
        const durations = events.flatMap((e) => (e.type === "tool-finished" ? [e.durationMs ?? -1] : []));
        expect(durations).toHaveLength(2);
        for (const duration of durations) expect(duration).toBeLessThan(180);
    });

    it("runs the calls of a concurrent tool at the same time", async () => {
        const { tool, maxActive } = overlapTool("lookup", true);
        const { provider } = scriptedModel([callTools(toolCall("c1", "lookup", {}), toolCall("c2", "lookup", {})), reply([text("done")])]);

        await runLoop(
            agentWith([tool]),
            [user("go")],
            makeSession(),
            options(provider, () => undefined),
        );

        expect(maxActive()).toBe(2);
    });

    it("does not order the calls of two runs against each other", async () => {
        const { tool, maxActive } = overlapTool("slow_write", false);
        const runOnce = (): Promise<unknown> => {
            const { provider } = scriptedModel([callTools(toolCall("c1", "slow_write", {})), reply([text("done")])]);
            return runLoop(
                agentWith([tool]),
                [user("go")],
                makeSession(),
                options(provider, () => undefined),
            );
        };

        await Promise.all([runOnce(), runOnce()]);

        expect(maxActive()).toBe(2);
    });
});

describe("runLoop — a sub-agent", () => {
    it("runs under a child session, and each event of the child names its call path and the call it runs in", async () => {
        const childEvents: Parameters<EmitFn>[0][] = [];
        const child = agentWith([echoTool()]);
        const childModel = scriptedModel([callTools(toolCall("k1", "echo", { text: "x" })), reply([text("child done")])]);
        const parentTool = defineTool({
            id: "delegate",
            description: "Runs the child.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: async (_input, ctx) => {
                const result = await runLoop({ ...child, id: "child-agent" }, [user("child task")], forSubAgent(ctx.session, "child-agent"), {
                    provider: childModel.provider,
                    signal: ctx.signal,
                    emit: (event) => {
                        childEvents.push(event);
                    },
                    turnUsage: ctx.turnUsage,
                    invocationId: ctx.invocationId,
                });
                return ok({ reason: result.finish.reason });
            },
        });
        const { provider } = scriptedModel([callTools(toolCall("p1", "delegate", {})), reply([text("done")])]);
        const { emit } = recordingEmit();
        const session = makeSession({ agentId: "root-agent", callPath: ["root-agent"] });

        await runLoop(agentWith([parentTool]), [user("go")], session, options(provider, emit));

        expect(childEvents.length).toBeGreaterThan(0);
        for (const event of childEvents) {
            expect("source" in event ? event.source : undefined).toEqual({
                agentId: "child-agent",
                callPath: ["root-agent", "child-agent"],
                invocationId: "p1",
            });
        }
        expect(session.provenance).toEqual({ agentId: "root-agent", callPath: ["root-agent"] });
    });
});

describe("runWithSalvage", () => {
    const hasSubmission = (steps: readonly LoopStep[]): boolean =>
        steps.some((step) => step.calls.some((call) => call.toolName === "submit" && call.output?.outcome === "ok"));

    it("sends one salvage request after a run that ends on prose, and only the terminal tools run in it", async () => {
        const runs: string[] = [];
        const agent = agentWith([namedTool("search", runs), namedTool("submit", runs)]);
        const { provider, calls } = scriptedModel([
            reply([text("I think the answer is clear.")]),
            callTools(toolCall("s1", "search", {}), toolCall("s2", "submit", {})),
            reply([text("submitted")]),
        ]);
        const { emit } = recordingEmit();

        const result = await runWithSalvage(agent, [user("go")], makeSession(), options(provider, emit), {
            tools: ["submit"],
            nudge: "Submit your answer now.",
            hasOutcome: hasSubmission,
        });

        expect(lastPromptUserText(calls[1])).toBe("Submit your answer now.");
        expect(runs).toEqual(["submit"]);
        expect(result.salvage?.firstFinish.reason).toBe("stop");
        expect(hasSubmission(result.steps)).toBe(true);
        expect(calls[1]?.tools).toEqual(calls[0]?.tools);
    });

    it("sends no salvage request after an aborted run", async () => {
        const controller = new AbortController();
        const abort = new DOMException("The user stopped the run.", "AbortError");
        const { provider, calls } = scriptedModel([{ breakAfter: [text("Thinking")], error: abort }, reply([text("unused")])]);
        const { emit } = recordingEmit();

        const result = await runWithSalvage(
            agentWith([namedTool("submit", [])]),
            [user("go")],
            makeSession(),
            options(provider, emit, { signal: controller.signal, onText: () => controller.abort(abort) }),
            { tools: ["submit"], nudge: "Submit.", hasOutcome: hasSubmission },
        );

        expect(result.finish.reason).toBe("aborted");
        expect(result.salvage).toBeNull();
        expect(calls).toHaveLength(1);
    });
});

describe("the classifier of a failed model call", () => {
    const failing = (status: number, headers: Record<string, string> = {}): APICallError =>
        new APICallError({
            message: `HTTP ${status}`,
            url: "https://model.test",
            requestBodyValues: {},
            statusCode: status,
            responseHeaders: headers,
            isRetryable: status >= 500,
        });

    async function failureOfRun(script: readonly ScriptStep[], maxRetries = 0): Promise<unknown> {
        const { provider } = scriptedModel(script, { maxRetries });
        const { emit } = recordingEmit();
        try {
            await runLoop(agentWith([]), [user("go")], makeSession(), options(provider, emit));
        } catch (err) {
            return err;
        }
        throw new Error("the run did not fail");
    }

    it("names a 503 on each retry a provider outage", async () => {
        const retryNow = { "retry-after-ms": "1" };
        const failure = await failureOfRun([{ fail: failing(503, retryNow) }, { fail: failing(503, retryNow) }, { fail: failing(503, retryNow) }], 2);
        expect(modelFailureOf(failure)).toEqual({ kind: "outage" });
    });

    it("names a status of the suspend map a billing refusal with its reason", async () => {
        expect(modelFailureOf(await failureOfRun([{ fail: failing(402) }]))).toEqual({ kind: "billing", reason: "payment_required" });
    });

    it("names a 401 a credential failure", async () => {
        expect(modelFailureOf(await failureOfRun([{ fail: failing(401) }]))).toEqual({ kind: "credential" });
    });

    it("names each other failure other", async () => {
        expect(modelFailureOf(await failureOfRun([{ fail: failing(422) }]))).toEqual({ kind: "other" });
        expect(modelFailureOf(new Error("a bug"))).toEqual({ kind: "other" });
    });
});

describe("runLoop — the values of a call", () => {
    type View = ToolCallView<{ path: string }, unknown>;

    const viewed = (view: View | "none", execute: (input: { path: string }) => Promise<Result<unknown, ToolError>>): Tool =>
        defineTool({
            id: "viewed",
            description: "Takes a path.",
            inputSchema: z.object({ path: z.string() }),
            describeCall: (input) => input.path,
            view,
            execute,
        });

    const showing: View = { input: (input) => input, result: (_input, result) => result, error: true };

    function finishedOf(events: readonly EmitEvent[]): Extract<EmitEvent, { type: "tool-finished" }> {
        const finished = events.find((e) => e.type === "tool-finished");
        if (finished?.type !== "tool-finished") throw new Error("the loop emitted no tool-finished");
        return finished;
    }

    function startedOf(events: readonly EmitEvent[]): Extract<EmitEvent, { type: "tool-started" }> {
        const started = events.find((e) => e.type === "tool-started");
        if (started?.type !== "tool-started") throw new Error("the loop emitted no tool-started");
        return started;
    }

    async function run(tool: Tool, input: unknown, extra: Partial<LoopOptions> = {}, session: ReturnType<typeof makeSession> = makeSession()) {
        const { provider } = scriptedModel([callTools(toolCall("c1", "viewed", input)), reply([text("done")])]);
        const { emit, events } = recordingEmit();
        const result = await runLoop(agentWith([tool]), [user("go")], session, options(provider, emit, extra));
        return { events, result };
    }

    it("gives the input and the result of an ok call on both events", async () => {
        const { events } = await run(
            viewed(showing, () => Promise.resolve(ok({ rows: 3 }))),
            { path: "data/a.csv" },
        );

        expect(startedOf(events)).toMatchObject({ detail: "data/a.csv", input: { kind: "json", text: '{"path":"data/a.csv"}', cut: false } });
        const finished = finishedOf(events);
        expect(finished).toMatchObject({
            outcome: "ok",
            input: { kind: "json", text: '{"path":"data/a.csv"}', cut: false },
            result: { kind: "json", text: '{"rows":3}', cut: false },
        });
        expect(finished.error).toBeUndefined();
    });

    it("gives the error text that the model reads on a failed call, and no result", async () => {
        const { events, result } = await run(
            viewed(showing, () => Promise.resolve(err({ error: "file not found: data/b.csv", retryable: false }))),
            { path: "data/b.csv" },
        );

        const finished = finishedOf(events);
        const modelText = JSON.stringify({ error: "file not found: data/b.csv", retryable: false });
        expect(toolResultsOf(result.messages)[0]).toMatchObject({ output: { type: "error-text", value: modelText } });
        expect(finished).toMatchObject({
            outcome: "error",
            input: { kind: "json", text: '{"path":"data/b.csv"}' },
            error: { kind: "text", text: "file not found: data/b.csv", cut: false },
        });
        expect(finished.result).toBeUndefined();
    });

    it("shows only the members that the view declares", async () => {
        const { events } = await run(
            viewed({ input: (input) => input }, () => Promise.resolve(ok({ rows: 3 }))),
            { path: "data/a.csv" },
        );

        const finished = finishedOf(events);
        expect(finished.input).toMatchObject({ kind: "json" });
        expect(finished.result).toBeUndefined();
        expect(finished.error).toBeUndefined();
    });

    it("shows the error of a failed call only when the view declares error", async () => {
        const { events } = await run(
            viewed({ input: (input) => input }, () => Promise.resolve(err({ error: "no", retryable: false }))),
            { path: "a" },
        );

        const finished = finishedOf(events);
        expect(finished).toMatchObject({ outcome: "error" });
        expect(finished.error).toBeUndefined();
    });

    it("gives no value for a tool that declares none", async () => {
        const { events } = await run(
            viewed("none", () => Promise.resolve(ok({ rows: 3 }))),
            { path: "data/a.csv" },
        );

        for (const event of [startedOf(events), finishedOf(events)]) {
            expect(event.input).toBeUndefined();
            expect(event).toMatchObject({ detail: "data/a.csv" });
        }
        const finished = finishedOf(events);
        expect(finished.result).toBeUndefined();
        expect(finished.error).toBeUndefined();
    });

    it("gives the kind of a helper object, and keeps a result field named kind as json", async () => {
        const view: View = {
            input: (input) => viewCode("javascript", input.path),
            result: (_input, result) => viewFields({ output: viewText("hello"), value: viewJson(result) }),
        };
        const { events } = await run(
            viewed(view, () => Promise.resolve(ok({ kind: "text", rows: 2 }))),
            { path: "return 1 + 1" },
        );

        const finished = finishedOf(events);
        expect(finished.input).toEqual({ kind: "code", language: "javascript", text: "return 1 + 1", cut: false });
        expect(finished.result).toEqual({
            kind: "fields",
            fields: [
                { name: "output", kind: "text", text: "hello", cut: false },
                { name: "value", kind: "json", text: '{"kind":"text","rows":2}', cut: false },
            ],
        });
    });

    it("gives no result for a member that throws, and the call gives its result to the model", async () => {
        const logger = createCapturingLogger();
        const view: View = {
            input: (input) => input,
            result: () => {
                throw new Error("the view broke");
            },
        };
        const { events, result } = await run(
            viewed(view, () => Promise.resolve(ok({ rows: 3 }))),
            { path: "a" },
            { logger },
        );

        const finished = finishedOf(events);
        expect(finished).toMatchObject({ outcome: "ok", input: { kind: "json" } });
        expect(finished.result).toBeUndefined();
        expect(toolResultsOf(result.messages)[0]).toMatchObject({ output: { type: "json", value: { rows: 3 } } });
        expect(logger.records.some((record) => record.level === "warn" && record.msg.includes("the result view of a tool failed"))).toBe(true);
    });

    it("gives no input for a member that throws", async () => {
        const view: View = {
            input: () => {
                throw new Error("the view broke");
            },
            result: (_input, result) => result,
        };
        const { events } = await run(
            viewed(view, () => Promise.resolve(ok({ rows: 3 }))),
            { path: "a" },
        );

        expect(startedOf(events).input).toBeUndefined();
        expect(finishedOf(events)).toMatchObject({ outcome: "ok", result: { kind: "json" } });
    });

    it("gives no value and one warning with the reason for a view that breaks a rule of the kinds", async () => {
        const logger = createCapturingLogger();
        const view: View = { result: () => viewFields({ a: viewText("1"), b: viewText("2"), c: viewText("3"), d: viewText("4"), e: viewText("5") }) };
        const { events, result } = await run(
            viewed(view, () => Promise.resolve(ok({}))),
            { path: "a" },
            { logger },
        );

        expect(finishedOf(events).result).toBeUndefined();
        expect(toolResultsOf(result.messages)[0]).toMatchObject({ output: { type: "json", value: {} } });
        const warns = logger.records.filter((record) => record.level === "warn" && record.msg.includes("cannot show"));
        expect(warns).toHaveLength(1);
        expect(warns[0]?.msg).toContain("result view");
        expect(warns[0]?.fields).toMatchObject({ tool: "viewed", reason: "a fields value holds more than 4 fields" });
    });

    it("gives no input and one warning for an input value that cannot serialize", async () => {
        const logger = createCapturingLogger();
        const cycle: Record<string, unknown> = {};
        cycle.self = cycle;
        const view: View = { input: () => cycle };
        const { events } = await run(
            viewed(view, () => Promise.resolve(ok({}))),
            { path: "a" },
            { logger },
        );

        expect(startedOf(events).input).toBeUndefined();
        expect(finishedOf(events).input).toBeUndefined();
        const warns = logger.records.filter((record) => record.level === "warn" && record.msg.includes("cannot show"));
        expect(warns).toHaveLength(1);
        expect(warns[0]?.msg).toContain("input view");
        expect(warns[0]?.fields).toMatchObject({ tool: "viewed", reason: "the value does not serialize to JSON" });
    });

    it("gives no warning for a member that gives undefined", async () => {
        const logger = createCapturingLogger();
        const view: View = { input: () => undefined, result: () => undefined };
        const { events } = await run(
            viewed(view, () => Promise.resolve(ok({}))),
            { path: "a" },
            { logger },
        );

        expect(startedOf(events).input).toBeUndefined();
        expect(finishedOf(events).result).toBeUndefined();
        expect(logger.records.filter((record) => record.level === "warn")).toEqual([]);
    });

    it("gives one warning for the invalid input view of a refused call", async () => {
        const logger = createCapturingLogger();
        const view: View = { input: () => viewCode("JavaScript", "1") };
        const { events } = await run(
            viewed(view, () => Promise.resolve(ok({}))),
            { path: "a" },
            { policy: { mask: "none" }, logger },
        );

        expect(startedOf(events).input).toBeUndefined();
        expect(finishedOf(events)).toMatchObject({ outcome: "error" });
        const warns = logger.records.filter((record) => record.level === "warn" && record.msg.includes("cannot show"));
        expect(warns).toHaveLength(1);
        expect(warns[0]?.fields).toMatchObject({ tool: "viewed" });
    });

    it("gives no input for an input that fails the parse, and still shows the error", async () => {
        const { events } = await run(
            viewed(showing, () => Promise.resolve(ok({}))),
            { path: 3 },
        );

        const finished = finishedOf(events);
        expect(startedOf(events).input).toBeUndefined();
        expect(finished).toMatchObject({ outcome: "error", error: { kind: "text" } });
        expect(finished.error?.kind === "text" ? finished.error.text : "").toContain("input validation failed");
        expect(finished.input).toBeUndefined();
    });

    it("gives no value for a call of a sub-agent", async () => {
        const session = makeSession({ agentId: "child-agent", callPath: ["root-agent", "child-agent"] });
        const { events } = await run(
            viewed(showing, () => Promise.resolve(ok({ rows: 3 }))),
            { path: "data/a.csv" },
            {},
            session,
        );

        for (const event of [startedOf(events), finishedOf(events)]) {
            expect(event.input).toBeUndefined();
            expect(event).toMatchObject({ detail: "data/a.csv" });
        }
        expect(finishedOf(events).result).toBeUndefined();
    });

    it("gives the refusal as the error of a refused call of a tool that declares none, with the detail of the call", async () => {
        const { events, result } = await run(
            viewed("none", () => Promise.resolve(ok({}))),
            { path: "data/a.csv" },
            { policy: { mask: "none" } },
        );

        const refusal = toolResultsOf(result.messages)[0]?.output;
        const refusalValue = parseUnknownRecord(refusal)?.value;
        const refusalText = typeof refusalValue === "string" ? refusalValue : "";
        expect(refusalText.length).toBeGreaterThan(0);
        expect(startedOf(events)).toMatchObject({ detail: "data/a.csv" });
        expect(startedOf(events).input).toBeUndefined();
        const finished = finishedOf(events);
        expect(finished).toMatchObject({ outcome: "error", detail: "data/a.csv", error: { kind: "text", text: refusalText, cut: false } });
        expect(finished.input).toBeUndefined();
    });

    it("gives the view input and the detail of a refused call of a tool that declares an input", async () => {
        const { events } = await run(
            viewed({ input: (input) => input }, () => Promise.resolve(ok({}))),
            { path: "data/a.csv" },
            { policy: { mask: "none" } },
        );

        expect(startedOf(events)).toMatchObject({ detail: "data/a.csv", input: { kind: "json", text: '{"path":"data/a.csv"}' } });
        expect(finishedOf(events)).toMatchObject({ outcome: "error", detail: "data/a.csv", input: { kind: "json" }, error: { kind: "text" } });
    });

    it("gives no value for a refused call of a sub-agent", async () => {
        const session = makeSession({ agentId: "child-agent", callPath: ["root-agent", "child-agent"] });
        const { events } = await run(
            viewed(showing, () => Promise.resolve(ok({}))),
            { path: "a" },
            { policy: { mask: "none" } },
            session,
        );

        expect(startedOf(events).input).toBeUndefined();
        const finished = finishedOf(events);
        expect(finished).toMatchObject({ outcome: "error", detail: "a" });
        expect(finished.input).toBeUndefined();
        expect(finished.error).toBeUndefined();
    });

    it("gives the input and the detail only for a call that the user denies", async () => {
        const asking = defineTool({
            id: "asking",
            description: "Asks for approval.",
            inputSchema: z.object({ path: z.string() }),
            describeCall: (input) => input.path,
            view: showing,
            approval: () => ({ title: "Edit a file", command: "edit notes.md" }),
            execute: () => Promise.resolve(ok({ ran: true })),
        });
        const { provider } = scriptedModel([callTools(toolCall("c1", "asking", { path: "notes.md" }))]);
        const { emit, events } = recordingEmit();

        await runLoop(
            agentWith([asking]),
            [user("go")],
            makeSession(),
            options(provider, emit, { approve: () => Promise.resolve({ kind: "denied", feedback: "no" }) }),
        );

        const finished = finishedOf(events);
        expect(startedOf(events)).toMatchObject({ detail: "notes.md", input: { kind: "json", text: '{"path":"notes.md"}' } });
        expect(finished).toMatchObject({ outcome: "denied", detail: "notes.md", input: { kind: "json", text: '{"path":"notes.md"}' } });
        expect(finished.result).toBeUndefined();
        expect(finished.error).toBeUndefined();
    });

    it("cuts a result over the cap and marks it, while the model reads the whole result", async () => {
        const long = "x".repeat(20_000);
        const { events, result } = await run(
            viewed({ result: (_input, value) => value }, () => Promise.resolve(ok(long))),
            { path: "a" },
        );

        const finished = finishedOf(events);
        expect(finished).toMatchObject({ result: { kind: "text", cut: true } });
        const shown = finished.result?.kind === "text" ? finished.result.text : undefined;
        expect(shown).toBe(`${"x".repeat(3072)}\n[... 11808 characters not shown ...]\n${"x".repeat(5120)}`);
        expect(toolResultsOf(result.messages)[0]).toMatchObject({ output: { type: "json", value: long } });
    });

    it("shows the result before the cut for the model", async () => {
        const long = `${"a".repeat(40_000)}END`;
        const { events } = await run(
            viewed({ result: (_input, value) => value }, () => Promise.resolve(ok({ text: long }))),
            { path: "a" },
        );

        const finished = finishedOf(events);
        const shown = finished.result?.kind === "json" ? finished.result.text : undefined;
        expect(shown?.endsWith('END"}')).toBe(true);
        expect(shown).toContain("[... 31822 characters not shown ...]");
    });

    it("removes a listed secret form from the shown input", async () => {
        const { events } = await run(
            viewed({ input: (input) => ({ command: input.path }) }, () => Promise.resolve(ok({}))),
            { path: "mysql --password hunter2" },
        );

        expect(JSON.stringify(startedOf(events).input)).not.toContain("hunter2");
    });
});

describe("the call records of a cut reply", () => {
    function cutReply(end: (stop: AbortController) => Error): {
        readonly folded: string[];
        readonly run: () => Promise<unknown>;
    } {
        const folded: string[] = [];
        const stop = new AbortController();
        const mark = defineTool({
            id: "mark",
            description: "Leave a mark.",
            inputSchema: z.object({ name: z.string() }),
            view: "none",
            describeCall: "none",
            foldCallRecord: (record: { readonly name: string }) => {
                folded.push(record.name);
            },
            execute: ({ name }) => Promise.resolve(ok(withToolCallRecord({ marked: name }, { name }))),
        });
        const cut = defineTool({
            id: "cut",
            description: "End the reply.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.reject(end(stop)),
        });
        const run = (): Promise<unknown> =>
            runLoop(agentWith([mark, cut]), [{ role: "user", content: "go" }], makeSession(), {
                provider: scriptedModel([callTools(toolCall("c1", "mark", { name: "done" }), toolCall("c2", "cut", {}))]).provider,
                emit: () => undefined,
                signal: stop.signal,
            }).then(
                ({ finish }) => finish.reason,
                (failure: unknown) => failure,
            );
        return { folded, run };
    }

    it("fold after a stop", async () => {
        const { folded, run } = cutReply((stop) => {
            stop.abort();
            return new DOMException("stopped", "AbortError");
        });

        expect(await run()).toBe("aborted");
        expect(folded).toEqual(["done"]);
    });

    /** A reply whose first call goes on after the abort of the second call, for `lateMs`. */
    async function stopBeside(lateMs: number): Promise<{ readonly folded: string[]; readonly output: unknown }> {
        const folded: string[] = [];
        const stop = new AbortController();
        const late = defineTool({
            id: "late",
            description: "End after the stop.",
            inputSchema: z.object({}),
            concurrent: true,
            view: "none",
            describeCall: "none",
            foldCallRecord: (record: { readonly name: string }) => {
                folded.push(record.name);
            },
            execute: async (_input, ctx) => {
                if (!ctx.signal.aborted) await once(ctx.signal, "abort");
                await sleep(lateMs, undefined, { ref: false });
                return ok(withToolCallRecord({ marked: true }, { name: "late" }));
            },
        });
        const stops = defineTool({
            id: "stops",
            description: "Stop the turn.",
            inputSchema: z.object({}),
            concurrent: true,
            view: "none",
            describeCall: "none",
            execute: () => {
                stop.abort();
                return Promise.reject(new DOMException("stopped", "AbortError"));
            },
        });
        const { messages, finish } = await runLoop(agentWith([late, stops]), [user("go")], makeSession(), {
            provider: scriptedModel([callTools(toolCall("c1", "late", {}), toolCall("c2", "stops", {}))]).provider,
            emit: () => undefined,
            signal: stop.signal,
        });
        expect(finish.reason).toBe("aborted");
        return { folded, output: toolResultsOf(messages).find((result) => result.toolCallId === "c1")?.output };
    }

    it("give the record and the result of a call that ends shortly after a stop", async () => {
        expect(await stopBeside(50)).toEqual({ folded: ["late"], output: { type: "json", value: { marked: true } } });
    });

    /** A tool that runs `body`, and its reads of the abort. */
    const toolOf = (id: string, concurrent: boolean, body: (signal: AbortSignal) => Promise<void>, folded: string[] = []): Tool =>
        defineTool({
            id,
            description: `Run ${id}.`,
            inputSchema: z.object({}),
            concurrent,
            view: "none",
            describeCall: "none",
            foldCallRecord: (record: { readonly name: string }) => {
                folded.push(record.name);
            },
            execute: async (_input, ctx) => {
                await body(ctx.signal);
                return ok(withToolCallRecord({ done: id }, { name: id }));
            },
        });

    const aborted = async (signal: AbortSignal): Promise<void> => {
        if (!signal.aborted) await once(signal, "abort");
    };

    /** Run a reply with one call of each tool, in order. A failure that pauses ends as `resumed`. */
    async function runBeside(
        tools: readonly Tool[],
        stop = new AbortController(),
        emit: LoopOptions["emit"] = () => undefined,
    ): Promise<{ readonly reason: string; readonly paused: unknown[]; readonly outputs: unknown[] }> {
        const paused: unknown[] = [];
        const script = [callTools(...tools.map((tool) => toolCall(tool.id, tool.id, {}))), reply([text("on")])];
        const { messages, finish } = await runLoop(agentWith([...tools]), [user("go")], makeSession(), {
            provider: scriptedModel(script).provider,
            emit,
            signal: stop.signal,
            pause: (failure, _attempt, signal) => {
                paused.push(failure);
                return Promise.resolve(signal.aborted ? "abort" : "resume");
            },
        });
        return { reason: finish.reason, paused, outputs: toolResultsOf(messages).map((result) => result.output) };
    }

    const NOT_RUN = { type: "error-text", value: NOT_RUN_TOOL_RESULT };
    const STOPPED = { type: "error-text", value: STOPPED_TOOL_RESULT };

    it("do not start a call that waits behind a call with a failure of the host", async () => {
        let ran = false;
        const fails = toolOf("fails", false, () => Promise.reject(new HostOutage()));
        const queued = toolOf("queued", false, () => {
            ran = true;
            return Promise.resolve();
        });

        const { reason, outputs } = await runBeside([fails, queued]);

        expect({ reason, ran, outputs }).toEqual({ reason: "stop", ran: false, outputs: [NOT_RUN, NOT_RUN] });
    });

    it("do not start a call that waits behind a call that a person stopped", async () => {
        let ran = false;
        const stop = new AbortController();
        const works = toolOf("works", false, async (signal) => {
            stop.abort();
            signal.throwIfAborted();
            await Promise.reject(new Error("the stop did not reach the call"));
        });
        const queued = toolOf("queued", false, () => {
            ran = true;
            return Promise.resolve();
        });

        const { reason, outputs } = await runBeside([works, queued], stop);

        expect({ reason, ran, outputs }).toEqual({ reason: "aborted", ran: false, outputs: [STOPPED, NOT_RUN] });
    });

    it("pause on the failure of the host that comes after the AbortError of a call beside it", async () => {
        const outage = new HostOutage("the vault does not answer");
        const stopped = toolOf("stopped", true, () => Promise.reject(new DOMException("the replay of a stopped call", "AbortError")));
        const fails = toolOf("fails", true, async (signal) => {
            await aborted(signal);
            throw outage;
        });

        const { reason, paused, outputs } = await runBeside([stopped, fails]);

        expect({ reason, outputs }).toEqual({ reason: "stop", outputs: [STOPPED, NOT_RUN] });
        expect(paused).toMatchObject([{ name: "HostOutage", message: outage.message }]);
    });

    it("read a call as stopped when it wraps the reason of the cut", async () => {
        const wraps = toolOf("wraps", true, async (signal) => {
            await aborted(signal);
            const reason: unknown = signal.reason;
            throw reason instanceof HostOutage ? new HostOutage("the script stopped", { cause: reason }) : reason;
        });
        const fails = toolOf("fails", true, () => Promise.reject(new HostOutage()));

        expect((await runBeside([wraps, fails])).outputs).toEqual([STOPPED, NOT_RUN]);
    });

    // Each of the next two tests waits the whole time that a stop gives to a call, thus they wait side by side.
    it.concurrent("do not hold a stop for a call that ignores it, and the model reads that the call started", async () => {
        expect(await stopBeside(60_000)).toEqual({ folded: [], output: { type: "error-text", value: STOPPED_TOOL_RESULT } });
        expect(STOPPED_TOOL_RESULT).toBe(
            "Stopped: this call started, and it was stopped before it gave a result. Nobody knows if it finished. Look at what it did before you run it again.",
        );
    }, 10_000);

    it.concurrent("end the wait for a call beside a failure of the host when a person stops the turn", async () => {
        const stop = new AbortController();
        const ignores = toolOf("ignores", true, async (signal) => {
            await aborted(signal);
            stop.abort();
            await sleep(60_000, undefined, { ref: false });
        });
        const fails = toolOf("fails", true, () => Promise.reject(new HostOutage()));
        const startedAt = performance.now();

        const { reason, outputs } = await runBeside([ignores, fails], stop);

        expect({ reason, outputs }).toEqual({ reason: "aborted", outputs: [STOPPED, NOT_RUN] });
        expect(performance.now() - startedAt).toBeGreaterThan(5_000);
    }, 20_000);

    it("do not fold after a cancel that comes after a failure of the host", async () => {
        const folded: string[] = [];
        const done = toolOf("done", true, () => Promise.resolve(), folded);
        const fails = toolOf("fails", true, () => Promise.reject(new HostOutage()));
        const canceled = toolOf("canceled", true, async (signal) => {
            await aborted(signal);
            throw new DBOSErrors.DBOSWorkflowCancelledError("w-1");
        });

        const ended = await runBeside([done, fails, canceled]).catch((failure: unknown) => failure);

        expect(ended).toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);
        expect(folded).toEqual([]);
    });

    it("end the wait for a call that ignores its signal when a cancel comes after a failure of the host", async () => {
        const released = Promise.withResolvers<undefined>();
        const ignores = toolOf("ignores", true, () => released.promise);
        const fails = toolOf("fails", true, () => Promise.reject(new HostOutage()));
        const canceled = toolOf("canceled", true, async (signal) => {
            await aborted(signal);
            // The loop is in its wait after this time. A cancel before the wait passes too, thus a slow machine gives no failure.
            await sleep(100);
            throw new DBOSErrors.DBOSWorkflowCancelledError("w-1");
        });

        const ended = runBeside([ignores, fails, canceled]).catch((failure: unknown) => failure);
        const end = await Promise.race([ended, sleep(3_000, "waits for the call")]);
        released.resolve(undefined);
        await ended;

        expect(end).toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);
    });

    it("fail, and do not pause, when the step of the call with the failure of the host is not stored", async () => {
        const fails = toolOf("fails", true, () => Promise.reject(new HostOutage()));
        const refused = new Error("the stream refused the event");
        const emit: LoopOptions["emit"] = (event) => (event.type === "tool-started" ? sleep(20).then(() => Promise.reject(refused)) : undefined);

        expect(await runBeside([fails], undefined, emit).catch((failure: unknown) => failure)).toBe(refused);
    });

    it("fail on a refused access with no wait, also behind an outage of the host", async () => {
        const fails = toolOf("fails", true, () => Promise.reject(new HostOutage()));
        const refused = toolOf("refused", true, async (signal) => {
            await aborted(signal);
            throw new AccessRefused("the account is closed", false);
        });

        expect(await runBeside([fails, refused]).catch((failure: unknown) => failure)).toMatchObject({ name: "AccessRefused", suspend: false });
    });

    it("pause on the first failure in the order of the calls, whichever comes first", async () => {
        const late = toolOf("late", true, async (signal) => {
            await aborted(signal);
            throw new CredentialRefused();
        });
        const fails = toolOf("fails", true, () => Promise.reject(new HostOutage()));

        expect((await runBeside([late, fails])).paused).toMatchObject([{ name: "CredentialRefused" }]);
        expect((await runBeside([fails, late])).paused).toMatchObject([{ name: "HostOutage" }]);
    });

    it("do not fold after a cancel of the workflow", async () => {
        const { folded, run } = cutReply(() => new DBOSErrors.DBOSWorkflowCancelledError("w-1"));

        expect(await run()).toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);
        expect(folded).toEqual([]);
    });
});

it("a call gives its result after `turnFiles` kept its reads, and a call that starts a workflow asks nothing", async () => {
    const order: string[] = [];
    const turnFiles: TurnFiles = {
        ofCall: async (_ctx, tool, execute) => {
            const result = await execute();
            await sleep(5);
            order.push(`kept ${tool}`);
            return result;
        },
        ofScript: () => Promise.reject(new Error("no script is under test")),
    };
    const toolOf = (id: string, startsWorkflow: boolean): Tool =>
        defineTool({
            id,
            description: "A tool of the test.",
            inputSchema: z.object({}),
            concurrent: true,
            startsWorkflow,
            view: "none",
            describeCall: "none",
            execute: () => {
                order.push(id);
                return Promise.resolve(ok({}));
            },
        });
    const { provider } = scriptedModel([callTools(toolCall("c1", "reads", {})), callTools(toolCall("c2", "starts", {})), reply([text("done")])]);

    await runLoop(agentWith([toolOf("reads", false), toolOf("starts", true)]), [], makeSession(), {
        provider,
        signal: new AbortController().signal,
        emit: (event) => {
            if (event.type === "tool-finished") order.push(`end ${event.name}`);
        },
        turnInput: [{ role: "user", content: "Go." }],
        turnFiles,
    });

    expect(order).toEqual(["reads", "kept reads", "end reads", "starts", "end starts"]);
});
