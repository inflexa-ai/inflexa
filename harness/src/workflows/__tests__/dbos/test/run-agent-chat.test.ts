/**
 * `send_to_agent` of a chat to a run agent, against the real engine. During the run, the message goes into the inbox
 * of the run agent and wakes its thread, and the call returns at once. After the run, the message starts a turn of the
 * run agent as the background call of the call, and the call policy of that turn masks the tools that change the run.
 * A stub workflow holds the input of each run, because the run agent reads its run from that input.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { APICallError } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { createAgentInstances, type AgentInstances } from "../../../../agents/instances.js";
import { runAgentHandleOf } from "../../../../agents/run-agent.js";
import { createSuggestAnswerTool, openRunAsksOf } from "../../../../agents/run-asks.js";
import { createRunAgentRole } from "../../../../agents/run-agent-turn.js";
import { makeFakeWorkspaceFs } from "../../../../agents/sandbox/__fixtures__/deps.js";
import { createThreadWatches } from "../../../../app/thread-stream.js";
import { createInMemoryCatalog, testCatalogServices, testRunSetup } from "../../../../catalog/memory.js";
import { defaultKindRegistry } from "../../../../inbox/kinds.js";
import { createSignalListener, type SignalListener } from "../../../../inbox/signals.js";
import { withTransaction } from "../../../../lib/db-result.js";
import { unwrapOrThrow } from "../../../../lib/result.js";
import { createCallLock } from "../../../../loop/call-lock.js";
import { inProcessSubAgent } from "../../../../loop/sub-agent.js";
import { makeSession } from "../../../../providers/__fixtures__/session.js";
import { insertRunAgent, runAgentThreadIdOf } from "../../../../state/agent-instances.js";
import { insertRun, upsertAnalysis } from "../../../../state/index.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../../../testing.js";
import { createAgentTools, type AgentRole } from "../../../../tools/agents.js";
import type { Tool, ToolContext } from "../../../../tools/define-tool.js";
import { RUN_MESSAGE_REFUSED, messageRefusalToRun } from "../../../../agents/run-entry.js";
import { createNoopLogger } from "../../../../lib/console-logger.js";
import { EMPTY_PROJECT_VIEW, type ProjectView, type ResolveProjectView } from "../../../../workspace/project-view.js";
import type { AgentSession } from "../../../../auth/types.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

/** The run workflow of a test: it only keeps its input, as the run agent reads it. */
const runWorkflow = DBOS.registerWorkflow(async (_input: unknown): Promise<void> => {}, { name: "run-agent-chat-run" });

let rig: DbosTestRig;
let listener: SignalListener;
const kinds = defaultKindRegistry();

beforeAll(async () => {
    rig = await setupDbosForTests("run_agent_chat");
    listener = createSignalListener(rig.pool, { fallbackMs: 500 });
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await listener.close();
    await rig.drop();
});

/** A run of an analysis with its run agent and a chat thread, in the status that the case names. */
async function runOf(ended: boolean): Promise<{ runId: string; analysisId: string; chat: string; runThreadId: string }> {
    // The handle of a run agent takes the hex digits of its run id.
    const runId = randomUUID();
    const analysisId = `a-${runId}`;
    const chat = `chat-${runId}`;
    unwrapOrThrow(await upsertAnalysis(rig.pool, analysisId, null));
    await rig.pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, $2, 'u-1')", [chat, analysisId]);
    unwrapOrThrow(await insertRun(rig.pool, { runId, analysisId, planId: null, workflowName: "executeAnalysis" }));
    unwrapOrThrow(await withTransaction(rig.pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })));
    const runThreadId = runAgentThreadIdOf(runId);
    if (ended) {
        await rig.pool.query("UPDATE cortex_runs SET status = 'completed', completed_at = now() WHERE run_id = $1", [runId]);
        await rig.pool.query("UPDATE cortex_analysis_threads SET run_outcome = 'produced' WHERE thread_id = $1", [runThreadId]);
    }
    const input = {
        analysisId,
        setup: testRunSetup(),
        planSummary: "A DE analysis of treated against control.",
        steps: [{ id: "T2S1", depends_on: [] }],
        planStepById: {
            T2S1: {
                id: "T2S1",
                name: "Differential expression",
                track: "T2",
                step_type: "analysis",
                question: "Which genes change between treated and control?",
                acceptance_criteria: ["A ranked DE table is produced."],
                depends_on: [],
                agent: "analyst",
                packages: [],
                status: "pending",
                maxSteps: 10,
            },
        },
        runSession: {
            identity: { user: "u-1", org: "org-1" },
            scope: { kind: "analysis", analysisId, projectId: "p1", threadId: chat },
            provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
            runFrame: { runId },
            auth: makeLocalAuth(),
        },
    };
    await (await DBOS.startWorkflow(runWorkflow, { workflowID: runId })(input)).getResult();
    return { runId, analysisId, chat, runThreadId };
}

function instancesOver(woken: string[]): AgentInstances {
    return createAgentInstances({
        pool: rig.pool,
        kinds,
        watches: createThreadWatches(() => listener),
        wake: (threadId) => {
            woken.push(threadId);
            return Promise.resolve();
        },
        stillRuns: () => Promise.resolve(false),
    });
}

/** A planner role that the test never starts: `start_agent` needs a startable role, and `send_to_agent` comes with it. */
const plannerStub: AgentRole = {
    kind: "planner",
    purpose: "plans.",
    firstMessage: (start) => start.brief,
    direct: () => Promise.reject(new Error("the planner of this test does not run")),
    turn: () => Promise.reject(new Error("the planner of this test does not run")),
};

/** `send_to_agent` of a chat, with the role of the run agent over a scripted model. */
function sendTool(
    script: readonly ScriptStep[],
    instances: AgentInstances,
    woken: string[],
    resolveProjectView?: ResolveProjectView,
): { send: Tool; calls: () => readonly { prompt: unknown }[] } {
    const model = scriptedModel(script);
    const role = createRunAgentRole(
        {
            pool: rig.pool,
            kinds,
            watches: createThreadWatches(() => listener),
            instances,
            wake: (threadId) => {
                woken.push(threadId);
                return Promise.resolve();
            },
            provider: model.provider,
            embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
            model: "claude-test",
            services: testCatalogServices(createInMemoryCatalog()),
            workspaceFs: makeFakeWorkspaceFs(),
            resolveWorkspaceRoot: () => Promise.resolve("/workspace"),
            pauseOf: () => undefined,
        },
        inProcessSubAgent,
    );
    const admitToRun =
        resolveProjectView === undefined
            ? undefined
            : (session: AgentSession, runId: string) => messageRefusalToRun({ resolveProjectView, logger: createNoopLogger() }, session, runId);
    const [, send] = createAgentTools({ roles: [plannerStub, role], instances: { instances, pool: rig.pool, admitToRun }, order: createCallLock() });
    if (send === undefined) throw new Error("send_to_agent was not made");
    return { send, calls: () => model.calls };
}

function contextOf(scope: { analysisId: string; threadId: string }, invocationId: string, user?: string): ToolContext {
    return {
        invocationId,
        session: makeSession({ user, scope: { kind: "analysis", projectId: "p1", ...scope }, agentId: "conversation-agent", callPath: ["conversation-agent"] }),
        signal: new AbortController().signal,
        callLock: createCallLock(),
        emit: () => undefined,
    };
}

type ItemRow = { kind: string; wake: boolean; payload: Record<string, unknown> };

async function itemsOf(threadId: string): Promise<ItemRow[]> {
    const { rows } = await rig.pool.query<ItemRow>("SELECT kind, wake, payload FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY seq", [threadId]);
    return rows;
}

describe("send_to_agent of a chat to a run agent", () => {
    it("puts a message during the run into the inbox of the run agent, wakes it, and returns at once", async () => {
        const run = await runOf(false);
        const woken: string[] = [];
        const instances = instancesOver(woken);
        const { send, calls } = sendTool([], instances, woken);

        const result = unwrapOrThrow(
            await send.execute(
                { to: runAgentHandleOf(run.runId), message: "Use FDR 0.1 for the enrichment." },
                contextOf({ analysisId: run.analysisId, threadId: run.chat }, "c1"),
            ),
        );

        expect(result).toMatchObject({ event: "queued" });
        expect((await itemsOf(run.runThreadId)).map((item) => [item.kind, item.wake, item.payload.text])).toEqual([
            ["agent.message", true, "Use FDR 0.1 for the enrichment."],
        ]);
        expect(woken).toEqual([run.runThreadId]);
        expect(calls()).toHaveLength(0);
    });

    describe("the entry of another person into the run", () => {
        const projectView: ProjectView = {
            project: { sources: [{ sourceId: "src1", name: "Raw", root: { hostPath: "/roots/src1" } }] },
            siblings: [],
            readable: { kind: "all" },
        };
        const viewsOf =
            (views: Record<string, ProjectView>): ResolveProjectView =>
            (session) =>
                Promise.resolve(views[session.identity.user] ?? EMPTY_PROJECT_VIEW);

        it("a guest cannot message the run agent of a wider run: the chat agent gets an error, and the run agent gets no item", async () => {
            const run = await runOf(false);
            const woken: string[] = [];
            const { send } = sendTool([], instancesOver(woken), woken, viewsOf({ "u-1": projectView, "u-2": EMPTY_PROJECT_VIEW }));

            const refused = await send.execute(
                { to: runAgentHandleOf(run.runId), message: "Drop the outliers." },
                contextOf({ analysisId: run.analysisId, threadId: run.chat }, "g1", "u-2"),
            );

            expect(refused._unsafeUnwrapErr()).toEqual({ error: RUN_MESSAGE_REFUSED, retryable: false });
            expect(await itemsOf(run.runThreadId)).toEqual([]);
            expect(woken).toEqual([]);
        });

        it("a member whose view holds the view of the run messages its run agent", async () => {
            const run = await runOf(false);
            const woken: string[] = [];
            const { send } = sendTool([], instancesOver(woken), woken, viewsOf({ "u-1": projectView, "u-2": projectView }));

            const sent = await send.execute(
                { to: runAgentHandleOf(run.runId), message: "Drop the outliers." },
                contextOf({ analysisId: run.analysisId, threadId: run.chat }, "m1", "u-2"),
            );

            expect(sent._unsafeUnwrap()).toMatchObject({ event: "queued" });
            expect((await itemsOf(run.runThreadId)).map((item) => item.payload.text)).toEqual(["Drop the outliers."]);
        });

        it("the launcher messages its run agent with no check of the views", async () => {
            const run = await runOf(false);
            const woken: string[] = [];
            const { send } = sendTool([], instancesOver(woken), woken, () => Promise.reject(new Error("the port is not read for the launcher")));

            const sent = await send.execute(
                { to: runAgentHandleOf(run.runId), message: "Keep FDR 0.05." },
                contextOf({ analysisId: run.analysisId, threadId: run.chat }, "l1", "u-1"),
            );

            expect(sent._unsafeUnwrap()).toMatchObject({ event: "queued" });
        });
    });

    it("queues the message of a chat to a run agent that asks, because the person answers the ask", async () => {
        const run = await runOf(false);
        await rig.pool.query("UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-1', pending_ask_question = 'Which organism?' WHERE thread_id = $1", [
            run.runThreadId,
        ]);
        const woken: string[] = [];
        const instances = instancesOver(woken);
        const { send } = sendTool([], instances, woken);

        const sent = unwrapOrThrow(
            await send.execute({ to: runAgentHandleOf(run.runId), message: "Mouse." }, contextOf({ analysisId: run.analysisId, threadId: run.chat }, "c1")),
        );

        expect(sent).toMatchObject({ event: "queued" });
        expect((await itemsOf(run.runThreadId)).map((item) => [item.kind, item.payload.text])).toEqual([["agent.message", "Mouse."]]);
    });

    it("puts the suggestion of a chat on the open ask, and refuses a run agent with no open ask", async () => {
        const run = await runOf(false);
        const detail = { question: "Which organism?", options: [] };
        await rig.pool.query(
            "UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-1', pending_ask_question = 'Which organism?', pending_ask_detail = $2::jsonb WHERE thread_id = $1",
            [run.runThreadId, JSON.stringify(detail)],
        );
        const suggest = createSuggestAnswerTool({ pool: rig.pool });
        const context = contextOf({ analysisId: run.analysisId, threadId: run.chat }, "s1");

        const suggested = await suggest.execute({ to: runAgentHandleOf(run.runId), text: "Human, as the study says." }, context);
        const refused = await suggest.execute({ to: "run-00000000", text: "Human." }, context);

        expect(unwrapOrThrow(suggested)).toMatchObject({ event: "suggested" });
        expect(refused.isErr() ? refused.error.error : undefined).toBe("The run-00000000 has no open question.");
        expect(unwrapOrThrow(await openRunAsksOf(rig.pool, run.analysisId))).toEqual([
            { ...detail, runId: run.runId, handle: runAgentHandleOf(run.runId), askId: "ask-1", suggestion: "Human, as the study says." },
        ]);
    });

    it("starts a turn after the run that answers from its context, masks submit, and keeps the synthesis", async () => {
        const run = await runOf(true);
        const woken: string[] = [];
        const instances = instancesOver(woken);
        const answer = "T2S1 used the lower threshold because the brief permits it for a small sample.";
        const { send, calls } = sendTool(
            [callTools(toolCall("s1", "submit", { synthesis: { overview: "A new synthesis.", themes: [], findings: [] } })), reply([text(answer)])],
            instances,
            woken,
        );

        const result = unwrapOrThrow(
            await send.execute(
                { to: runAgentHandleOf(run.runId), message: "Why did T2S1 use a lower threshold?" },
                contextOf({ analysisId: run.analysisId, threadId: run.chat }, "c1"),
            ),
        );

        expect(result).toMatchObject({ from: runAgentHandleOf(run.runId), answer });
        const [, second] = calls();
        expect(JSON.stringify(second?.prompt)).toContain("The tool submit is not available for this request");
        const { rows } = await rig.pool.query<{ status: string; run_outcome: string }>(
            "SELECT runs.status, threads.run_outcome FROM cortex_runs runs JOIN cortex_analysis_threads threads ON threads.run_id = runs.run_id WHERE runs.run_id = $1",
            [run.runId],
        );
        expect(rows).toEqual([{ status: "completed", run_outcome: "produced" }]);
        expect(woken).toEqual([]);
    });

    it("gives an error to the call when a turn after the run fails, and the run stays completed", async () => {
        const run = await runOf(true);
        const woken: string[] = [];
        const instances = instancesOver(woken);
        const failure = new APICallError({
            message: "bad request",
            url: "https://model.test/v1/messages",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
        });
        const { send } = sendTool([{ fail: failure }], instances, woken);

        // The tool adapter of the loop gives a throw of execute to the model as the error result of the call.
        await expect(
            send.execute(
                { to: runAgentHandleOf(run.runId), message: "Why did T2S1 use a lower threshold?" },
                contextOf({ analysisId: run.analysisId, threadId: run.chat }, "c1"),
            ),
        ).rejects.toThrow("bad request");
        const { rows } = await rig.pool.query<{ status: string; run_outcome: string }>(
            "SELECT runs.status, threads.run_outcome FROM cortex_runs runs JOIN cortex_analysis_threads threads ON threads.run_id = runs.run_id WHERE runs.run_id = $1",
            [run.runId],
        );
        expect(rows).toEqual([{ status: "completed", run_outcome: "produced" }]);
    });
});
