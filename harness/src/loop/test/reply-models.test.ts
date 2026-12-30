import { describe, expect, it } from "bun:test";
import { ok } from "neverthrow";
import { z } from "zod";

import type { AnsweredBy } from "../../provenance/answered-by.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { callTools, fallback, reply, scriptedModel, text, toolCall, type ScriptedReply } from "../../testing.js";
import { defineTool, withToolCallRecord } from "../../tools/define-tool.js";
import { runLoop } from "../run-loop.js";

/** Run one script, and give the model of each call as the call and its record saw it, and the models of each reply. */
async function modelsOf(script: readonly ScriptedReply[], askedModel?: string, providerSlug?: string) {
    const called: [string, AnsweredBy][] = [];
    const folded: AnsweredBy[] = [];
    const replies: (readonly AnsweredBy[])[] = [];
    const act = defineTool({
        id: "act",
        description: "Act.",
        inputSchema: z.object({}),
        view: "none",
        describeCall: "none",
        foldCallRecord: (_record, by) => folded.push(by),
        execute: (_input, ctx) => {
            called.push([ctx.invocationId, ctx.by]);
            return Promise.resolve(ok(withToolCallRecord({ done: true }, { done: true })));
        },
    });
    const { provider } = scriptedModel(script, { modelId: "big-5" });
    const agent = { id: "test-agent", systemPrompt: "", model: "big-5", tools: [act], maxIterations: 5 };
    await runLoop(agent, [{ role: "user", content: "go" }], makeSession(), {
        provider: providerSlug === undefined ? provider : { ...provider, bind: (binding) => ({ ...provider.bind(binding), providerSlug }) },
        askedModel,
        signal: new AbortController().signal,
        emit: () => undefined,
        recordModels: (models) => {
            replies.push(models);
            return Promise.resolve();
        },
    });
    expect(folded).toEqual(called.map(([, by]) => by));
    return { called: Object.fromEntries(called), replies };
}

const act = (id: string) => toolCall(id, "act", {});
const done = reply([text("done")]);
const hop = (model?: string) => ({ anthropic: { iterations: [{ type: "fallback_message", model: model ?? null }] } });

describe("the model that wrote a call", () => {
    it("is the model that the reply names", async () => {
        const { called, replies } = await modelsOf([callTools(act("a")), done]);
        expect(called).toEqual({ a: { model: "big-5" } });
        expect(replies).toEqual([[{ model: "big-5" }], [{ model: "big-5" }]]);
    });

    it("is another one after the mark of a move, and the asked model stands beside it", async () => {
        const moved = { ...callTools(act("before"), fallback("big-5", "small-4"), act("after")), providerMetadata: hop("small-4") };
        const { called, replies } = await modelsOf([moved, done]);
        expect(called).toEqual({ before: { model: "big-5" }, after: { model: "small-4", askedModel: "big-5" } });
        expect(replies[0]).toEqual([{ model: "big-5" }, { model: "small-4", askedModel: "big-5" }]);
    });

    it("names no model that wrote nothing before the move", async () => {
        const { replies } = await modelsOf([{ ...callTools(fallback("big-5", "small-4"), act("a")), providerMetadata: hop("small-4") }, done]);
        expect(replies[0]).toEqual([{ model: "small-4", askedModel: "big-5" }]);
    });

    it("comes from the end of a reply that another model wrote from its start", async () => {
        const { called, replies } = await modelsOf([{ ...callTools(act("a")), providerMetadata: hop("small-4") }, done]);
        expect(called).toEqual({ a: { model: "small-4", askedModel: "big-5" } });
        expect(replies[0]).toEqual([{ model: "small-4", askedModel: "big-5" }]);
    });

    it("is null when the provider names no model", async () => {
        const { called, replies } = await modelsOf([{ ...callTools(act("a")), modelId: "" }, { ...callTools(act("b")), providerMetadata: hop() }, done]);
        expect(called).toEqual({ a: { model: null }, b: { model: null } });
        expect(replies.slice(0, 2)).toEqual([[{ model: null }], [{ model: null }]]);
    });

    it.each([
        ["big-5-20260101", undefined],
        ["big-5-2026-01-01", undefined],
        ["big-5-mini", "big-5"],
        ["big-5-0x123456", "big-5"],
        ["big-5---12345678", "big-5"],
        ["big-50", "big-5"],
    ])("%s has the asked model %p", async (modelId, askedModel) => {
        const { called } = await modelsOf([{ ...callTools(act("a")), modelId }, done]);
        expect(called).toEqual({ a: askedModel === undefined ? { model: modelId } : { model: modelId, askedModel } });
    });

    it.each([
        ["vendor/big-5", "big-5", { model: "big-5" }],
        ["vendor/big-5", "vendor/big-5", { model: "big-5" }],
        ["big-5", "vendor/big-5", { model: "big-5" }],
        ["vendor/big-5", "big-5-20260101", { model: "big-5-20260101" }],
        ["gateway/vendor/big-5", "vendor/big-5", { model: "big-5" }],
        ["vendor/big-5", "small-4", { model: "small-4", askedModel: "big-5" }],
        ["vendor/big-5", "vendor/small-4", { model: "small-4", askedModel: "big-5" }],
    ])("asked as %s and answered as %s names no vendor", async (asked, modelId, by) => {
        const { called, replies } = await modelsOf(
            [
                { ...callTools(act("a")), modelId },
                { ...done, modelId },
            ],
            asked,
        );
        expect(called).toEqual({ a: by });
        expect(replies).toEqual([[by], [by]]);
    });

    it("holds only an id that the database can store", async () => {
        const nameOf = async (modelId: string) => (await modelsOf([{ ...callTools(act("a")), modelId }, done])).replies[0];
        expect(await nameOf("small\u0000-4\ud800")).toEqual([{ model: "small-4", askedModel: "big-5" }]);
        expect(await nameOf("big-5\n")).toEqual([{ model: "big-5" }]);
        expect(await nameOf("m".repeat(5_000))).toEqual([{ model: "m".repeat(200), askedModel: "big-5" }]);
        expect(await nameOf("\u0000")).toEqual([{ model: null }]);
        expect(await nameOf("vendor/")).toEqual([{ model: null }]);
    });

    it("names no vendor after the mark of a move", async () => {
        const moved = { ...callTools(fallback("vendor/big-5", "vendor/small-4"), act("a")), providerMetadata: hop("vendor/small-4") };
        const { called } = await modelsOf([moved, done], "vendor/big-5");
        expect(called).toEqual({ a: { model: "small-4", askedModel: "big-5" } });
    });

    it("keeps the asked model of the work that the run continues", async () => {
        const { called } = await modelsOf([callTools(act("a")), done], "huge-6");
        expect(called).toEqual({ a: { model: "big-5", askedModel: "huge-6" } });
    });

    it("records a valid provider slug alongside model and askedModel, and drops an invalid slug", async () => {
        const valid = await modelsOf([{ ...callTools(act("a")), modelId: "small-4" }, done], "huge-6", "deepseek");
        expect(valid.called).toEqual({ a: { provider: "deepseek", model: "small-4", askedModel: "huge-6" } });
        expect(valid.replies).toEqual([
            [{ provider: "deepseek", model: "small-4", askedModel: "huge-6" }],
            [{ provider: "deepseek", model: "big-5", askedModel: "huge-6" }],
        ]);

        const invalid = await modelsOf([{ ...callTools(act("a")), modelId: "small-4" }, done], "huge-6", "Bad Provider");
        expect(invalid.called).toEqual({ a: { model: "small-4", askedModel: "huge-6" } });
        expect(invalid.replies[0]).toEqual([{ model: "small-4", askedModel: "huge-6" }]);
    });
});
