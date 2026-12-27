/**
 * The planner as an agent instance of a thread: `start_agent` makes a numbered instance, `send_to_agent` continues
 * its history, the reports count their generations, a message answers a blocking ask, a progress coalesces, the sends
 * that the tree refuses, the roster, and the stream of the instance thread. The planner runs in the process of the
 * test, over a scripted model.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import type { DurableStreamRecord } from "@dbos-inc/vercel-ai";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeFakeWorkspaceFs } from "../sandbox/__fixtures__/deps.js";
import { readTurnContext } from "../../app/chat-turn.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createThreadWatches, readThread, type ThreadEvent } from "../../app/thread-stream.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import { defaultKindRegistry, renderItems } from "../../inbox/kinds.js";
import { createSignalListener, type SignalListener } from "../../inbox/signals.js";
import { chunkOfFrame, type ChatStreamSource } from "../../loop/chat-stream.js";
import { createCallLock } from "../../loop/call-lock.js";
import { inProcessSubAgent, type SubAgentRegistrar } from "../../loop/sub-agent.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { z } from "zod";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { createThreadAgentResolver } from "../../runtime/assemble.js";
import { GeneratePlanOutputSchema } from "../../schemas/plan-schemas.js";
import { instanceThreadIdOf, type AgentInstance } from "../../state/agent-instances.js";
import { callTools, scriptedModel, toolCall, type ScriptStep } from "../../testing.js";
import type { Tool, ToolContext } from "../../tools/define-tool.js";
import { createAgentTools } from "../../tools/agents.js";
import { createPlannerRole } from "../../tools/research/generate-plan.js";
import { createAgentInstances, renderRoster, type AgentInstances } from "../instances.js";
import { fixedTurnAgent } from "../turn-agent.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";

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
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, $2, 'u-1')", [threadId, analysisId]);
    return { analysisId, threadId };
}

function instancesOver(options: { readonly woken?: string[]; readonly stillRuns?: () => Promise<boolean>; readonly askCapMs?: number } = {}): AgentInstances {
    return createAgentInstances({
        pool,
        kinds,
        watches: createThreadWatches(() => listener),
        wake: (threadId) => {
            options.woken?.push(threadId);
            return Promise.resolve();
        },
        // A turn of this file runs in the process, thus it runs until the test ends it.
        stillRuns: options.stillRuns ?? (() => Promise.resolve(true)),
        askCapMs: options.askCapMs,
    });
}

function contextOf(scope: { analysisId: string; threadId: string }, invocationId: string): ToolContext {
    return {
        by: { model: "test-model" },
        invocationId,
        session: makeSession({
            user: "u-1",
            scope: { kind: "analysis", projectId: "p1", ...scope },
            agentId: "conversation-agent",
            callPath: ["conversation-agent"],
        }),
        signal: new AbortController().signal,
        callLock: createCallLock(),
        emit: () => undefined,
    };
}

/** `start_agent` and `send_to_agent` over a planner of a scripted model. */
function plannerTools(script: readonly ScriptStep[], instances: AgentInstances, registrar: SubAgentRegistrar = inProcessSubAgent) {
    const model = scriptedModel(script);
    const role = createPlannerRole(
        {
            conversation: { provider: model.provider, model: "claude-test" },
            pool,
            services: testCatalogServices(createInMemoryCatalog()),
            workspace: { workspaceFs: makeFakeWorkspaceFs(), pool },
            instances,
        },
        registrar,
    );
    const [start, send] = createAgentTools({ roles: [role], instances: { instances, pool }, order: createCallLock() });
    if (start === undefined || send === undefined) throw new Error("the agent tools were not made");
    return { start, send, model };
}

/** The start of a planner for a request. */
const plan = (request: string) => ({ role: "planner" as const, brief: `Plan this: ${request}`, request });

/** A planner instance of a thread, started outside a call. */
const startPlanner = (instances: AgentInstances, scope: { analysisId: string; threadId: string }, startId = "start-1"): Promise<AgentInstance> =>
    instances.start({ analysisId: scope.analysisId, projectId: "project-1", parentThreadId: scope.threadId, kind: "planner", startId });

/** Run a tool call to its result. */
const call = async (tool: Tool, input: unknown, ctx: ToolContext) => (await tool.execute(input, ctx))._unsafeUnwrap();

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

/** The brief of the runner that each submitted plan carries. */
const RUNNER_BRIEF = { goal: "Compare the treated samples with the controls.", matters: [], limits: [], latitude: "fixed" } as const;
const submit = (id: string, name: string) => callTools(toolCall(id, "submit", { plan: candidate(name), runner_brief: RUNNER_BRIEF }));

const promptText = (call: { prompt: unknown }): string => JSON.stringify(call.prompt);

describe("the planner instance", () => {
    it("starts a numbered planner thread, continues its history in a message, and counts the generations", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const { start, send, model } = plannerTools([submit("s1", "First plan"), submit("s2", "Revised plan")], instances);

        const first = await call(start, plan("Which genes differ?"), contextOf(scope, "call-1"));
        const second = await call(send, { to: "planner-1", message: "Use a paired design." }, contextOf(scope, "call-2"));

        expect(first).toMatchObject({ event: "plan_complete", from: "planner-1", generation: 1 });
        expect(second).toMatchObject({ event: "plan_complete", from: "planner-1", generation: 2 });
        const planner = instanceThreadIdOf(scope.threadId, "planner", "call-1");
        const { rows } = await pool.query<{ thread_id: string; thread_type: string; parent_thread_id: string; instance_key: string }>(
            "SELECT thread_id, thread_type, parent_thread_id, instance_key FROM cortex_analysis_threads WHERE parent_thread_id = $1",
            [scope.threadId],
        );
        expect(rows).toEqual([{ thread_id: planner, thread_type: "planner", parent_thread_id: scope.threadId, instance_key: "1" }]);
        // The second turn sends the first turn and then the new message.
        const revision = promptText(model.calls[1] ?? { prompt: null });
        expect(revision).toContain("Which genes differ?");
        expect(revision).toContain("First plan");
        expect(revision).toContain("Use a paired design.");
        const turns = await pool.query("SELECT status FROM cortex_thread_turns WHERE thread_id = $1 ORDER BY start_seq", [planner]);
        expect(turns.rows).toEqual([{ status: "done" }, { status: "done" }]);
    });

    it("writes the thread of the chat into each plan of a planner instance", async () => {
        const scope = await conversation();
        const { start, send } = plannerTools([submit("s1", "First plan"), submit("s2", "Revised plan")], instancesOver());

        await call(start, plan("Which genes differ?"), contextOf(scope, "call-1"));
        await call(send, { to: "planner-1", message: "Use a paired design." }, contextOf(scope, "call-2"));

        const { rows } = await pool.query("SELECT plan->>'title' AS title, thread_id FROM cortex_plans WHERE analysis_id = $1 ORDER BY title", [
            scope.analysisId,
        ]);
        expect(rows).toEqual([
            { title: "First plan", thread_id: scope.threadId },
            { title: "Revised plan", thread_id: scope.threadId },
        ]);
    });

    it("starts a second planner with the next number, and the first one still takes a message", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const { start, send } = plannerTools([submit("s1", "First plan"), submit("s2", "Second plan"), submit("s3", "First plan, revised")], instances);

        await call(start, plan("Which genes differ?"), contextOf(scope, "call-1"));
        const second = await call(start, plan("Which pathways change?"), contextOf(scope, "call-2"));
        const revised = await call(send, { to: "planner-1", message: "Add a QC step." }, contextOf(scope, "call-3"));

        expect(second).toMatchObject({ from: "planner-2", generation: 1 });
        expect(revised).toMatchObject({ from: "planner-1", generation: 2 });
        expect((await instances.instancesOf(scope.threadId)).map((instance) => instance.handle)).toEqual(["planner-1", "planner-2"]);
    });

    it("refuses a message to a handle that no agent of the thread has, and names the agents", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        await startPlanner(instances, scope);
        const { send } = plannerTools([], instances);

        const refused = await send.execute({ to: "planner-9", message: "Add a QC step." }, contextOf(scope, "call-2"));

        expect(refused._unsafeUnwrapErr().error).toBe("No agent has the handle planner-9. The agents of this conversation: planner-1.");
        const letters = await pool.query("SELECT handle, reason FROM cortex_agent_dead_letters WHERE thread_id = $1", [scope.threadId]);
        expect(letters.rows).toEqual([{ handle: "planner-9", reason: "unknown_handle" }]);
    });

    it("blocks on ask until a message answers it, and the answering call starts no turn", async () => {
        const scope = await conversation();
        const woken: string[] = [];
        const instances = instancesOver({ woken });
        const { start, send, model } = plannerTools(
            [callTools(toolCall("a1", "ask", { question: "Which organism is the data from?" })), submit("s1", "Mouse plan")],
            instances,
        );

        const planning = start.execute(plan("Which genes differ?"), contextOf(scope, "call-1"));
        const ask = await waitForItem(scope.threadId, "agent.ask");
        expect(ask.wake).toBe(true);
        const rendered = renderItems(kinds, [{ ...ask, threadId: scope.threadId, seq: 1, count: 1 }])[0]?.text ?? "";
        expect(rendered).toContain('<from agent="planner-1" kind="ask" generation="1">');
        expect(rendered).toContain("Which organism is the data from?\n</from>");
        expect(rendered).toContain("Answer with send_to_agent to planner-1 only from a fact that this conversation holds.");

        const answered = await call(send, { to: "planner-1", message: "Mouse" }, contextOf(scope, "call-2"));
        expect(answered).toMatchObject({ event: "answer_sent" });

        expect((await planning)._unsafeUnwrap()).toMatchObject({ event: "plan_complete", generation: 1 });
        // The ask commits its item before it wakes the thread, thus only the end of the planner proves the wake.
        expect(woken).toEqual([scope.threadId]);
        expect(model.calls).toHaveLength(2);
        expect(promptText(model.calls[1] ?? { prompt: null })).toContain("Mouse");
    });

    it("takes one answer for an ask, and a second message waits in the inbox for the next step", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const instance = await startPlanner(instances, scope);
        await pool.query(
            "UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-1', pending_ask_question = 'Which organism?', active_turn_id = 'turn-asking' WHERE thread_id = $1",
            [instance.threadId],
        );

        const first = await instances.send({ instance, text: "Mouse", callId: "call-2", turnId: "turn-send-1" });
        const second = await instances.send({ instance, text: "Human", callId: "call-3", turnId: "turn-send-2" });

        expect(first.kind).toBe("answered");
        expect(second.kind).toBe("queued");
        const items = await pool.query("SELECT kind, state, payload->>'text' AS text FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY seq", [
            instance.threadId,
        ]);
        expect(items.rows).toEqual([
            { kind: "agent.answer", state: "new", text: "Mouse" },
            { kind: "agent.message", state: "new", text: "Human" },
        ]);
    });

    it("queues a message to an instance whose turn runs and does not ask", async () => {
        const scope = await conversation();
        const instances = instancesOver({ stillRuns: () => Promise.resolve(true) });
        const instance = await startPlanner(instances, scope);
        await pool.query("UPDATE cortex_analysis_threads SET active_turn_id = 'turn-running' WHERE thread_id = $1", [instance.threadId]);
        const { send } = plannerTools([], instances);

        const queued = await call(send, { to: "planner-1", message: "Change the plan." }, contextOf(scope, "call-2"));

        expect(queued).toMatchObject({
            event: "queued",
            message: "The planner-1 works, and it takes the message at its next step. Its report comes as a notification.",
        });
        const items = await pool.query("SELECT kind, state FROM cortex_inbox_items WHERE thread_id = $1", [instance.threadId]);
        expect(items.rows).toEqual([{ kind: "agent.message", state: "new" }]);
    });

    it("coalesces two progress notes into one item that wakes nothing", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const instance = await startPlanner(instances, scope);
        const progress = instances.toolsFor(instance, { turnId: "turn-1", generation: 1 }).find((tool) => tool.id === "progress");
        if (progress === undefined) throw new Error("the instance has a progress tool");

        (await progress.execute({ text: "Searched the studies." }, contextOf(scope, "p-1")))._unsafeUnwrap();
        (await progress.execute({ text: "Drafted the steps." }, contextOf(scope, "p-2")))._unsafeUnwrap();

        const { rows } = await pool.query("SELECT kind, wake, count, payload->>'text' AS text FROM cortex_inbox_items WHERE thread_id = $1", [scope.threadId]);
        expect(rows).toEqual([{ kind: "agent.progress", wake: false, count: 2, text: "Drafted the steps." }]);
    });

    it("gives the roster of the thread as a context record, and no record for a thread with no instance", async () => {
        const scope = await conversation();
        const turnDeps = { pool, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) };
        const session = {
            identity: { user: "u-1", org: "org-1" },
            scope: { kind: "analysis", analysisId: scope.analysisId, projectId: "project-1" },
            auth: makeLocalAuth(),
        } as const;
        expect((await readTurnContext(turnDeps, session, { threadId: scope.threadId, threadType: "conversation" })).rosterContext).toBeUndefined();
        await startPlanner(instancesOver(), scope);

        const { rosterContext } = await readTurnContext(turnDeps, session, { threadId: scope.threadId, threadType: "conversation" });

        expect(rosterContext).toBe(renderRoster(await instancesOver().instancesOf(scope.threadId)));
        expect(rosterContext).toContain("- planner-1: idle, 0 report(s)");
    });

    it("gives a message to a working planner at its next step", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        let sent: unknown;
        const { start, send, model } = plannerTools(
            [
                async () => {
                    sent = await call(send, { to: "planner-1", message: "Use the batch as a covariate." }, contextOf(scope, "call-2"));
                    return callTools(toolCall("p1", "progress", { text: "Drafted the steps." }));
                },
                submit("s1", "Plan with batch"),
            ],
            instances,
        );

        const result = await call(start, plan("Which genes differ?"), contextOf(scope, "call-1"));

        expect(sent).toMatchObject({ event: "queued" });
        expect(promptText(model.calls[1] ?? { prompt: null })).toContain("Use the batch as a covariate.");
        expect(result).toMatchObject({ event: "plan_complete", from: "planner-1", generation: 1 });
    });

    it("continues the turn with a message that arrives before its end, and the revision gets its own plan", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const { start, send, model } = plannerTools(
            [
                async () => {
                    await call(send, { to: "planner-1", message: "Also add a QC step." }, contextOf(scope, "call-2"));
                    return submit("s1", "First plan");
                },
                submit("s2", "Plan with QC"),
            ],
            instances,
        );

        const result = GeneratePlanOutputSchema.parse(await call(start, plan("Which genes differ?"), contextOf(scope, "call-1")));

        expect(model.calls).toHaveLength(2);
        expect(promptText(model.calls[1] ?? { prompt: null })).toContain("Also add a QC step.");
        expect(result).toMatchObject({ event: "plan_complete", from: "planner-1", generation: 1 });
        const plans = await pool.query<{ plan_id: string; parent_plan_id: string | null }>(
            "SELECT plan_id, parent_plan_id FROM cortex_plans WHERE analysis_id = $1 ORDER BY created_at",
            [scope.analysisId],
        );
        expect(plans.rows).toHaveLength(2);
        const [firstPlan, revised] = plans.rows;
        expect(revised).toEqual({ plan_id: result.planId ?? "", parent_plan_id: firstPlan?.plan_id ?? null });
        const planner = instanceThreadIdOf(scope.threadId, "planner", "call-1");
        const turns = await pool.query("SELECT status FROM cortex_thread_turns WHERE thread_id = $1", [planner]);
        expect(turns.rows).toEqual([{ status: "done" }]);
        const state = await pool.query("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [planner]);
        expect(state.rows).toEqual([{ active_turn_id: null }]);
    });

    it("resolves no chat agent for an instance thread", () => {
        const resolver = createThreadAgentResolver({ conversation: fixedTurnAgent({ id: "c", systemPrompt: "", model: "m", tools: [], maxIterations: 1 }) });
        expect(resolver.forThread("planner").isErr()).toBe(true);
        expect(resolver.forThread("analogy").isErr()).toBe(true);
    });

    it("gives the turns of the instance in its stream, and the ask in the stream of the parent with its sender", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const { start, send } = plannerTools([callTools(toolCall("a1", "ask", { question: "Which organism?" })), submit("s1", "Plan")], instances);
        const planning = start.execute(plan("Which genes differ?"), contextOf(scope, "call-1"));
        await waitForItem(scope.threadId, "agent.ask");
        await call(send, { to: "planner-1", message: "Mouse" }, contextOf(scope, "call-2"));
        (await planning)._unsafeUnwrap();
        const planner = instanceThreadIdOf(scope.threadId, "planner", "call-1");

        const instanceEvents = await readAll(planner);
        expect(instanceEvents.flatMap((event) => (event.type === "item" ? [[event.kind, event.source]] : []))).toEqual([
            ["agent.message", `thread:${scope.threadId}`],
            ["agent.answer", `thread:${scope.threadId}`],
        ]);
        const types = new Set<string>(instanceEvents.map((event) => event.type));
        expect(["turn-started", "frame", "turn-ended"].every((type) => types.has(type))).toBe(true);
        const parentEvents = await readAll(scope.threadId);
        expect(parentEvents.find((event) => event.type === "item")).toMatchObject({
            kind: "agent.ask",
            source: `instance:${planner}`,
            display: { title: "planner-1 asks", detail: "Which organism?" },
        });
        // The instance stream has no message frames of the parent, thus each item carries the display of its kind.
        const displays = instanceEvents.flatMap((event) => (event.type === "item" ? [event.display] : []));
        expect(displays.map((display) => display.title)).toEqual(["Message to planner-1", "Answer to planner-1"]);
        expect(displays[0]?.detail).toContain("Which genes differ?");
        expect(displays[1]?.detail).toBe("Mouse");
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

describe("the fixes of the review of the agent instances", () => {
    it("ignores the ask of a turn that no longer runs, and a new message starts a turn", async () => {
        const scope = await conversation();
        const instances = instancesOver({ stillRuns: () => Promise.resolve(false) });
        const instance = await startPlanner(instances, scope);
        await pool.query(
            "UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-old', pending_ask_question = 'Which organism?', active_turn_id = 'turn-gone' WHERE thread_id = $1",
            [instance.threadId],
        );

        const sent = await instances.send({ instance, text: "A new question.", callId: "c-9", turnId: "turn-new" });

        expect(sent.kind).toBe("message");
    });

    it("clears the ask of a turn that ends with no report", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const instance = await startPlanner(instances, scope);
        await instances.beginTurn(instance.threadId, "turn-1");
        await pool.query("UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-1', pending_ask_question = 'Which organism?' WHERE thread_id = $1", [
            instance.threadId,
        ]);

        await instances.endTurn(instance.threadId, "turn-1", { round: 0, opening: [], messages: [], status: "failed", reported: false });

        const { rows } = await pool.query("SELECT pending_ask_id, active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [instance.threadId]);
        expect(rows).toEqual([{ pending_ask_id: null, active_turn_id: null }]);
    });

    it("counts one report for a turn whose end runs again", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const instance = await startPlanner(instances, scope);
        await instances.beginTurn(instance.threadId, "turn-1");

        const end = { round: 0, opening: [], messages: [], status: "done", reported: true } as const;
        const first = await instances.endTurn(instance.threadId, "turn-1", end);
        const again = await instances.endTurn(instance.threadId, "turn-1", end);

        expect([first, again]).toEqual([{ generation: 1 }, { generation: 1 }]);
    });

    it("gives no answer at the cap of the ask, and the agent continues", async () => {
        const scope = await conversation();
        const instances = instancesOver({ askCapMs: 300 });
        const instance = await startPlanner(instances, scope);
        const ask = instances.toolsFor(instance, { turnId: "turn-1", generation: 1 }).find((tool) => tool.id === "ask");
        if (ask === undefined) throw new Error("the instance has an ask tool");

        const result = (await ask.execute({ question: "Which organism is the data from?" }, contextOf(scope, "a-1")))._unsafeUnwrap();

        expect(result).toMatchObject({ answer: null });
        const { rows } = await pool.query("SELECT pending_ask_id FROM cortex_analysis_threads WHERE thread_id = $1", [instance.threadId]);
        expect(rows).toEqual([{ pending_ask_id: null }]);
    });

    it("ends the ask at once when the turn of the instance no longer runs", async () => {
        const scope = await conversation();
        const instances = instancesOver({ stillRuns: () => Promise.resolve(false) });
        const instance = await startPlanner(instances, scope);
        const ask = instances.toolsFor(instance, { turnId: "turn-1", generation: 1 }).find((tool) => tool.id === "ask");
        if (ask === undefined) throw new Error("the instance has an ask tool");

        const started = Date.now();
        await expect(ask.execute({ question: "Which organism is the data from?" }, contextOf(scope, "a-1"))).rejects.toThrow("no longer runs");
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it("refuses a placeholder question, and no ask reaches the parent", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const instance = await startPlanner(instances, scope);
        const ask = instances.toolsFor(instance, { turnId: "turn-1", generation: 1 }).find((tool) => tool.id === "ask");
        if (ask === undefined) throw new Error("the instance has an ask tool");

        expect(ask.inputSchema.safeParse({ question: "Placeholder, not used" }).success).toBe(false);
        const { rows } = await pool.query("SELECT 1 FROM cortex_inbox_items WHERE thread_id = $1", [scope.threadId]);
        expect(rows).toEqual([]);
    });

    it("keeps the request and the lineage of the plan in a revision through a message", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        const { start, send } = plannerTools([submit("s1", "First plan"), submit("s2", "Revised plan")], instances);

        const first = await call(start, plan("Which genes differ?"), contextOf(scope, "call-1"));
        const second = await call(send, { to: "planner-1", message: "Use a paired design. Sample 3 was sequenced again." }, contextOf(scope, "call-2"));

        const firstId = GeneratePlanOutputSchema.parse(first).planId ?? "";
        const secondId = GeneratePlanOutputSchema.parse(second).planId ?? "";
        const { rows } = await pool.query<{ plan_id: string; parent_plan_id: string | null; request: string }>(
            "SELECT plan_id, parent_plan_id, plan->>'request' AS request FROM cortex_plans WHERE plan_id = $1",
            [secondId],
        );
        expect(rows).toEqual([{ plan_id: secondId, parent_plan_id: firstId, request: "Which genes differ?" }]);
        const message = await pool.query<{ text: string }>("SELECT payload->>'text' AS text FROM cortex_inbox_items WHERE item_id = $1", [
            `agent.message:${instanceThreadIdOf(scope.threadId, "planner", "call-1")}:call-2`,
        ]);
        expect(message.rows[0]?.text).toContain("Use a paired design.");
        expect(message.rows[0]?.text).toContain("Sample 3 was sequenced again.");
    });

    it("shows no card of the plan in the call, and the summary of the call carries the sender and the generation", async () => {
        const scope = await conversation();
        const instances = instancesOver();
        // The summary of the call.done item, as the end of the child workflow gives it for the result of the body.
        let summary: string | undefined;
        const withCall: SubAgentRegistrar = (_name, body, options) => async (payload, ctx) => {
            const result = await body({
                payload,
                ctx,
                loop: { signal: ctx.signal, emit: ctx.emit, invocationId: ctx.invocationId, turnUsage: ctx.turnUsage },
                durably: (_step, run) => run(),
                patched: () => Promise.resolve(true),
                call: { callId: "turn-1:call-1", threadId: scope.threadId },
            });
            summary = options?.summaryOf?.(result);
            return result;
        };
        const { start } = plannerTools([submit("s1", "Plan")], instances, withCall);

        await call(start, plan("Which genes differ?"), contextOf(scope, "call-1"));

        const parts = await pool.query<{ seq: number; type: string }>(
            "SELECT seq, frame->>'type' AS type FROM cortex_call_parts WHERE call_id = 'turn-1:call-1'",
        );
        expect(parts.rows).toEqual([]);
        const [header, result, close] = (summary ?? "").split("\n");
        expect([header, close]).toEqual(['<from agent="planner-1" kind="report" generation="1">', "</from>"]);
        expect(parseJsonAs(result ?? "null", GeneratePlanOutputSchema)).toMatchObject({ event: "plan_complete", from: "planner-1", generation: 1 });
    });

    it("runs a fresh planner in the call for a call with no thread, and shows no card", async () => {
        const instances = instancesOver();
        const { start } = plannerTools([submit("s1", "Plan")], instances);
        const scope = await conversation();
        const emitted: unknown[] = [];
        const ctx: ToolContext = {
            ...contextOf(scope, "call-1"),
            session: makeSession({
                scope: { kind: "analysis", analysisId: scope.analysisId, projectId: "p1" },
                agentId: "conversation-agent",
                callPath: ["conversation-agent"],
            }),
            emit: (event) => {
                emitted.push(event);
            },
        };

        const output = await call(start, plan("Which genes differ?"), ctx);

        expect(output).toMatchObject({ event: "plan_complete" });
        expect(output).not.toHaveProperty("from");
        expect(emitted.some((event) => z.object({ type: z.string() }).safeParse(event).data?.type === "data-plan")).toBe(false);
        const { rows } = await pool.query("SELECT 1 FROM cortex_analysis_threads WHERE parent_thread_id = $1", [scope.threadId]);
        expect(rows).toEqual([]);
    });
});
