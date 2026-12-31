import { describe, expect, test } from "bun:test";

import { makeSession } from "../../providers/__fixtures__/session.js";
import type { ProvFact } from "../event-map.js";
import { callOf, turnCallOf, writesFiles } from "../turn-call.js";

const by = { model: "m-1", askedModel: "m-0" };
const turn = { turnId: "turn-1", atMs: 7 };
const chat = makeSession({ scope: { kind: "analysis", analysisId: "a-1", projectId: "p-1", threadId: "t-1" } });
const call = { invocationId: "c-1", by, turn, session: chat };

describe("the common part of the facts of a call", () => {
    const inChat = { analysisId: "a-1", threadId: "t-1", turnId: "turn-1", runId: null, callId: "c-1", atMs: 7, userId: chat.identity.user, ...by };

    test("a call of a chat has its turn, its thread, its person, and its model", () => {
        expect(turnCallOf(call)).toEqual(inChat);
        expect(callOf(call)).toEqual(inChat);
    });

    test("a call of a run agent has its run", () => {
        expect(callOf({ ...call, session: { ...chat, runFrame: { runId: "r-1" } } })).toEqual({ ...inChat, runId: "r-1" });
    });

    test("a call of a step has its step, and no person", () => {
        const step = { ...chat, runFrame: { runId: "r-1", stepId: "s-1" } };
        expect(callOf({ ...call, session: step })).toEqual({ analysisId: "a-1", runId: "r-1", stepId: "s-1", callId: "c-1", atMs: 7, ...by });
    });

    test("a call with no turn, or of a session with no thread, is a defect", () => {
        const noThread = makeSession({ scope: { kind: "analysis", analysisId: "a-1", projectId: "p-1" } });
        expect(() => turnCallOf({ ...call, turn: undefined })).toThrow("needs the turn of its loop");
        expect(() => turnCallOf({ ...call, session: noThread })).toThrow("needs the thread of its session");
    });
});

test("a fact of a write takes the name of its tool from the list of the tools that write files", () => {
    const hash = `sha256:${"0".repeat(64)}` as const;
    const file = { path: "x.csv", identity: { analysisId: "a-1", version: hash }, hash, size: 1 };
    const fact: Extract<ProvFact, { type: "turn_file_written" }> = { type: "turn_file_written", ...turnCallOf(call), tool: "write_file", file };
    // @ts-expect-error -- a new writer must be in the list first, else its lost calls have no gap.
    const unknown: typeof fact = { ...fact, tool: "new_writer" };
    expect([fact.tool, unknown.tool, "read_file"].map(writesFiles)).toEqual([true, false, false]);
});
