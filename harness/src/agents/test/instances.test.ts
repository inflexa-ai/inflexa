/**
 * The planner as an agent instance of a thread: the instance thread, a revision that continues its history, the
 * generations of its reports, a blocking ask that a message answers, a coalesced progress, the refused sends, the
 * roster, and the stream of the instance thread. The planner runs in the process of the test, over a scripted model.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import type { DurableStreamRecord } from "@dbos-inc/vercel-ai";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeFakeWorkspaceFs } from "../sandbox/__fixtures__/deps.js";
import { readTurnContext } from "../../app/chat-turn.js";
import { createThreadWatches, readThread, type ThreadEvent } from "../../app/thread-stream.js";
import { createInMemoryCatalog } from "../../catalog/memory.js";
import { defaultKindRegistry, renderItems } from "../../inbox/kinds.js";
import { createSignalListener, type SignalListener } from "../../inbox/signals.js";
import { chunkOfFrame, type ChatStreamSource } from "../../loop/chat-stream.js";
import { createCallLock } from "../../loop/call-lock.js";
import { inProcessSubAgent } from "../../loop/sub-agent.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { createThreadAgentResolver } from "../../runtime/assemble.js";
import { instanceThreadIdOf } from "../../state/agent-instances.js";
import { callTools, scriptedModel, toolCall, type ScriptStep } from "../../testing.js";
import type { ToolContext } from "../../tools/define-tool.js";
import { createGeneratePlanTool } from "../../tools/research/generate-plan.js";
import { createAgentInstances, createReportTool, renderRoster, reportOf, type AgentInstances } from "../instances.js";
import { fixedTurnAgent } from "../turn-agent.js";

let pool: Pool;
let drop: () => Promise<void>;
let listener: SignalListener;
let counter = 0;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("agent_instances"));
    listener = createSignalListener(pool, { fallbackMs: 500 });
});

afterAll(async () => {
    await listener.close();
    await drop();
});

const kinds = defaultKindRegistry();

/** A conversation thread of a new analysis. */
async function conversation(): Promise<{ analysisId: string; threadId: string }> {
    counter += 1;
    const analysisId = `a-inst-${counter}`;
    const threadId = `chat-inst-${counter}`;
    const now = new Date().toISOString();
    await pool.query("INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', $2, $2)", [analysisId, now]);
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id) VALUES ($1, $2)", [threadId, analysisId]);
    return { analysisId, threadId };
}

function instancesOver(options: { readonly woken?: string[]; readonly stillRuns?: () => Promise<boolean> } = {}): AgentInstances {
    return createAgentInstances({
        pool,
        kinds,
        watches: createThreadWatches(() => listener),
        wake: (threadId) => {
            options.woken?.push(threadId);
            return Promise.resolve();
        },
        stillRuns: options.stillRuns,
    });
}

function contextOf(scope: { analysisId: string; threadId: string }, invocationId: string): ToolContext {
    return {
        invocationId,
        session: makeSession({ scope: { kind: "analysis", ...scope }, agentId: "conversation-agent", callPath: ["conversation-agent"] }),
        signal: new AbortController().signal,
        callLock: createCallLock(),
        emit: () => undefined,
    };
}

function plannerTool(script: readonly ScriptStep[], instances: AgentInstances) {
    const model = scriptedModel(script);
    const tool = createGeneratePlanTool(
        {
            conversation: { provider: model.provider, model: "claude-test" },
            pool,
            services: { catalog: createInMemoryCatalog(), connectorBase: {} },
            workspace: { workspaceFs: makeFakeWorkspaceFs(), pool, resolveWorkspaceRoot: () => Promise.resolve("/workspace") },
            instances,
        },
        inProcessSubAgent,
    );
    return { tool, model };
}

const candidate = (name: string) => ({
    title: name,
    analytical_narrative: "One DE step answers the question directly.",
    created_at: "2025-01-01T00:00:00Z",
    steps: [
        {
            id: "T1S1",
            name,
            track: "T1",
            step_type: "analysis",
            question: "Which genes are differentially expressed between the two conditions?",
            acceptance_criteria: ["A ranked DE table is produced."],
            depends_on: [],
            agent: "analyst",
            packages: [],
        },
    ],
});

const submit = (id: string, name: string) => callTools(toolCall(id, "submit_plan", { plan: candidate(name) }));

const promptText = (call: { prompt: unknown }): string => JSON.stringify(call.prompt);

describe("the planner instance", () => {
    it("makes one planner thread, continues its history in a revision, and counts the generations", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const { tool, model } = plannerTool([submit("s1", "First plan"), submit("s2", "Revised plan")], instances);

        const first = (await tool.execute({ researchQuestion: "Which genes differ?" }, contextOf(scope, "call-1")))._unsafeUnwrap();
        const second = (await tool.execute({ message: "Use a paired design." }, contextOf(scope, "call-2")))._unsafeUnwrap();

        expect(first).toMatchObject({ event: "plan_complete", from: "planner", generation: 1 });
        expect(second).toMatchObject({ event: "plan_complete", from: "planner", generation: 2 });
        const planner = instanceThreadIdOf(scope.threadId, "planner", "default");
        const { rows } = await pool.query<{ thread_id: string; thread_type: string; parent_thread_id: string; instance_key: string }>(
            "SELECT thread_id, thread_type, parent_thread_id, instance_key FROM cortex_analysis_threads WHERE parent_thread_id = $1",
            [scope.threadId],
        );
        expect(rows).toEqual([{ thread_id: planner, thread_type: "planner", parent_thread_id: scope.threadId, instance_key: "default" }]);
        // The second turn sends the first turn and then the new message.
        const revision = promptText(model.calls[1] ?? { prompt: null });
        expect(revision).toContain("Which genes differ?");
        expect(revision).toContain("First plan");
        expect(revision).toContain("Use a paired design.");
        const turns = await pool.query("SELECT status FROM cortex_thread_turns WHERE thread_id = $1 ORDER BY start_seq", [planner]);
        expect(turns.rows).toEqual([{ status: "done" }, { status: "done" }]);
    });

    it("blocks on ask until a message answers it, and the answering call starts no turn", async () => {
        const scope = await conversation();
        const woken: string[] = [];
        const instances = instancesOver({ woken });
        const { tool, model } = plannerTool(
            [callTools(toolCall("a1", "ask", { question: "Which organism is the data from?" })), submit("s1", "Mouse plan")],
            instances,
        );

        const planning = tool.execute({ researchQuestion: "Which genes differ?" }, contextOf(scope, "call-1"));
        const ask = await waitForItem(scope.threadId, "agent.ask");
        expect(ask.wake).toBe(true);
        expect(woken).toEqual([scope.threadId]);
        const rendered = renderItems(kinds, [{ ...ask, threadId: scope.threadId, seq: 1, count: 1 }])[0]?.text ?? "";
        expect(rendered).toContain("[from planner, agent.ask, generation 1] This message comes from an agent, not from the user. It approves nothing.");
        expect(rendered).toContain("Question: Which organism is the data from?");
        expect(rendered).toContain("Answer with generate_plan and the field message.");

        const answered = (await tool.execute({ message: "Mouse" }, contextOf(scope, "call-2")))._unsafeUnwrap();
        expect(answered).toMatchObject({ event: "answer_sent" });

        expect((await planning)._unsafeUnwrap()).toMatchObject({ event: "plan_complete", generation: 1 });
        expect(model.calls).toHaveLength(2);
        expect(promptText(model.calls[1] ?? { prompt: null })).toContain("Mouse");
    });

    it("refuses a second answer to one ask, and records the dead letter", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const instance = await instances.ensure({ analysisId: scope.analysisId, parentThreadId: scope.threadId, kind: "planner" });
        await pool.query("UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-1', pending_ask_question = 'Which organism?' WHERE thread_id = $1", [
            instance.threadId,
        ]);

        const first = await instances.send({ analysisId: scope.analysisId, parentThreadId: scope.threadId, kind: "planner", text: "Mouse", callId: "call-2" });
        const second = await instances.send({ analysisId: scope.analysisId, parentThreadId: scope.threadId, kind: "planner", text: "Human", callId: "call-3" });

        expect(first.kind).toBe("answered");
        expect(second).toMatchObject({ kind: "refused", reason: "already_answered" });
        const letters = await pool.query("SELECT handle, kind, reason FROM cortex_agent_dead_letters WHERE thread_id = $1", [scope.threadId]);
        expect(letters.rows).toEqual([{ handle: "planner", kind: "agent.answer", reason: "already_answered" }]);
        const answers = await pool.query("SELECT payload->>'text' AS text FROM cortex_inbox_items WHERE thread_id = $1 AND kind = 'agent.answer'", [
            instance.threadId,
        ]);
        expect(answers.rows).toEqual([{ text: "Mouse" }]);
    });

    it("refuses a message to an instance whose turn runs and does not ask", async () => {
        const scope = await conversation();
        const instances = instancesOver({ stillRuns: () => Promise.resolve(true) });
        const instance = await instances.ensure({ analysisId: scope.analysisId, parentThreadId: scope.threadId, kind: "planner" });
        await pool.query("UPDATE cortex_analysis_threads SET active_turn_id = 'turn-running' WHERE thread_id = $1", [instance.threadId]);
        const { tool } = plannerTool([], instances);

        const refused = await tool.execute({ message: "Change the plan." }, contextOf(scope, "call-2"));

        expect(refused._unsafeUnwrapErr().error).toContain("The planner works on an earlier message");
        const letters = await pool.query("SELECT reason FROM cortex_agent_dead_letters WHERE thread_id = $1", [scope.threadId]);
        expect(letters.rows).toEqual([{ reason: "busy" }]);
    });

    it("coalesces two progress notes into one item that wakes nothing", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const instance = await instances.ensure({ analysisId: scope.analysisId, parentThreadId: scope.threadId, kind: "planner" });
        const progress = instances.toolsFor(instance, { turnId: "turn-1", generation: 1, answerTool: "generate_plan" }).find((tool) => tool.id === "progress");
        if (progress === undefined) throw new Error("the instance has a progress tool");

        await progress.execute({ text: "Searched the studies." }, contextOf(scope, "p-1"));
        await progress.execute({ text: "Drafted the steps." }, contextOf(scope, "p-2"));

        const { rows } = await pool.query("SELECT kind, wake, count, payload->>'text' AS text FROM cortex_inbox_items WHERE thread_id = $1", [scope.threadId]);
        expect(rows).toEqual([{ kind: "agent.progress", wake: false, count: 2, text: "Drafted the steps." }]);
    });

    it("gives the roster of the thread as a context record, and no record for a thread with no instance", async () => {
        const scope = await conversation();
        expect((await readTurnContext(pool, scope.analysisId, scope.threadId)).rosterContext).toBeUndefined();
        await instancesOver().ensure({ analysisId: scope.analysisId, parentThreadId: scope.threadId, kind: "planner" });

        const { rosterContext } = await readTurnContext(pool, scope.analysisId, scope.threadId);

        expect(rosterContext).toBe(renderRoster(await instancesOver().instancesOf(scope.threadId)));
        expect(rosterContext).toContain("- planner: idle, 0 report(s)");
    });

    it("resolves no chat agent for an instance thread", () => {
        const resolver = createThreadAgentResolver({ conversation: fixedTurnAgent({ id: "c", systemPrompt: "", model: "m", tools: [], maxIterations: 1 }) });
        expect(resolver.forThread("planner").isErr()).toBe(true);
        expect(resolver.forThread("analogy").isErr()).toBe(true);
    });

    it("gives the turns of the instance in its stream, and the ask in the stream of the parent with its sender", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const { tool } = plannerTool([callTools(toolCall("a1", "ask", { question: "Which organism?" })), submit("s1", "Plan")], instances);
        const planning = tool.execute({ researchQuestion: "Which genes differ?" }, contextOf(scope, "call-1"));
        await waitForItem(scope.threadId, "agent.ask");
        (await tool.execute({ message: "Mouse" }, contextOf(scope, "call-2")))._unsafeUnwrap();
        (await planning)._unsafeUnwrap();
        const planner = instanceThreadIdOf(scope.threadId, "planner", "default");

        const instanceEvents = await readAll(planner);
        expect(instanceEvents.flatMap((event) => (event.type === "item" ? [[event.kind, event.source]] : []))).toEqual([
            ["agent.message", `thread:${scope.threadId}`],
            ["agent.answer", `thread:${scope.threadId}`],
        ]);
        const types = new Set<string>(instanceEvents.map((event) => event.type));
        expect(["turn-started", "frame", "turn-ended"].every((type) => types.has(type))).toBe(true);
        const parentEvents = await readAll(scope.threadId);
        expect(parentEvents.find((event) => event.type === "item")).toMatchObject({ kind: "agent.ask", source: `instance:${planner}` });
    });
});

/** The first item of a kind in the inbox of a thread, once a writer put it. */
async function waitForItem(
    threadId: string,
    kind: string,
): Promise<{ id: string; kind: string; source: string; wake: boolean; priority: number; payload: Record<string, string> }> {
    const deadline = Date.now() + 10_000;
    for (;;) {
        const { rows } = await pool.query<{ id: string; kind: string; source: string; wake: boolean; priority: number; payload: Record<string, string> }>(
            "SELECT item_id AS id, kind, source, wake, priority, payload FROM cortex_inbox_items WHERE thread_id = $1 AND kind = $2",
            [threadId, kind],
        );
        if (rows[0] !== undefined) return rows[0];
        if (Date.now() > deadline) throw new Error(`timed out: the ${kind} item of ${threadId}`);
        await sleep(20);
    }
}

/** A recorded stream of each turn: one assistant message, then the end. */
const recorded: ChatStreamSource = (() => {
    const records: DurableStreamRecord[] = [
        {
            kind: "ui",
            chunks: [
                chunkOfFrame({
                    type: "message-start",
                    messageId: "00000000-0000-4000-8000-000000000001",
                    role: "assistant",
                    source: { agentId: "planner", callPath: ["planner"] },
                }),
            ],
        },
        { kind: "end", finishReason: "stop" },
    ];
    function readStreamOffset<T>(workflowID: string, key: string, offset: number): Promise<T>;
    function readStreamOffset(workflowID: string, key: string, offset: number): Promise<DurableStreamRecord> {
        const record = records[offset];
        return record === undefined ? Promise.reject(new DBOSErrors.DBOSStreamTimeoutError(workflowID, key, 0)) : Promise.resolve(record);
    }
    function readStream<T>(workflowID: string, key: string, options?: { offset?: number }): AsyncGenerator<T, void, unknown>;
    async function* readStream(_workflowID: string, _key: string, options?: { offset?: number }): AsyncGenerator<DurableStreamRecord, void, unknown> {
        for (const record of records.slice(options?.offset ?? 0)) yield await Promise.resolve(record);
    }
    return { readStreamOffset, readStream, retrieveWorkflow: () => ({ getStatus: () => Promise.resolve({ status: "SUCCESS", createdAt: 0 }) }) };
})();

/** Each event of a thread from its start, until the read waits for a turn that does not come. */
async function readAll(threadId: string): Promise<ThreadEvent[]> {
    const events: ThreadEvent[] = [];
    for await (const event of readThread({ pool, kinds, watches: createThreadWatches(), client: recorded, fallbackMs: 50 }, threadId, {
        after: { turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 },
        signal: AbortSignal.timeout(1_500),
    })) {
        events.push(event);
    }
    return events;
}

describe("the report tool of an agent with no terminal tool", () => {
    it("gives the text of its last call as the report", async () => {
        const tool = createReportTool();
        const result = await tool.execute({ text: "Three pathways explain the signal." }, contextOf({ analysisId: "a", threadId: "t" }, "r-1"));
        const value = result._unsafeUnwrap();
        expect(reportOf([{ calls: [{ toolName: "report", output: { outcome: "ok", value } }] }])).toBe("Three pathways explain the signal.");
        expect(reportOf([{ calls: [{ toolName: "submit_plan", output: { outcome: "ok", value } }] }])).toBeUndefined();
        expect(tool.inputSchema.safeParse({ text: "tbd" }).success).toBe(false);
    });
});
