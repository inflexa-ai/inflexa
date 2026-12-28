/**
 * The wake turn of a run agent, against the real engine and a scripted model. A stub workflow holds the input of each
 * run and waits for the outcome of its run agent, as the run body does. The tests read the tool results in the model
 * requests, the decisions of the run, the items of the subscribed chats, and the outcome that the run got.
 */

import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { APICallError } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { createAgentInstances, type AgentInstances } from "../../../../agents/instances.js";
import { runAgentHandleOf } from "../../../../agents/run-agent.js";
import { answerRunAsk, openRunAsksOf, type RunAsk } from "../../../../agents/run-asks.js";
import { RUN_AGENT_OUTCOME_TOPIC, RunAgentOutcomeSchema, registerRunAgentTurns, type RunAgentOutcome } from "../../../../agents/run-agent-turn.js";
import { makeFakeWorkspaceFs } from "../../../../agents/sandbox/__fixtures__/deps.js";
import { createThreadWatches, readThread, type ThreadEvent, type ThreadWatches } from "../../../../app/thread-stream.js";
import { CredentialRefused } from "../../../../catalog/sign-in.js";
import { createInMemoryCatalog, testCatalogServices, testRunSetup } from "../../../../catalog/memory.js";
import { putItem } from "../../../../inbox/items.js";
import { defaultKindRegistry } from "../../../../inbox/kinds.js";
import { createSignalListener, type SignalListener } from "../../../../inbox/signals.js";
import { withTransaction } from "../../../../lib/db-result.js";
import { computeSha256 } from "../../../../lib/fs-helpers.js";
import { parseJsonAs } from "../../../../lib/parse-json.js";
import { unwrapOrThrow } from "../../../../lib/result.js";
import { createCallLock } from "../../../../loop/call-lock.js";
import type { LoopOptions } from "../../../../loop/run-loop.js";
import { makeSession } from "../../../../providers/__fixtures__/session.js";
import type { ChatProvider } from "../../../../providers/types.js";
import { RunSynthesisSchema } from "../../../../schemas/run-synthesis.js";
import type { RunnerBrief } from "../../../../schemas/workflow-state.js";
import { insertRunAgent, readInstance, runAgentThreadIdOf, startStepInstance, stepThreadIdOf } from "../../../../state/agent-instances.js";
import { insertRun, upsertAnalysis } from "../../../../state/index.js";
import { seedStepItem } from "../../../../state/__fixtures__/items.js";
import { decisionsOf } from "../../../../state/run-decisions.js";
import { stepWatchersOf, subscribeThread } from "../../../../state/run-subscriptions.js";
import { chatHandleOf } from "../../../../inbox/agent-kinds.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../../../testing.js";
import { stepSummaryPaths } from "../../../../workspace/paths.js";
import { readAccessOver } from "../../../../workspace/__fixtures__/read-access.js";
import type { SessionFileWrite } from "../../../../workspace/session-files.js";
import { EMPTY_PROJECT_VIEW, type ProjectView, type ProjectViewFailure } from "../../../../workspace/project-view.js";
import { completeProfileOfSource, sourceProfileResult, viewOfSources } from "../../../../app/__fixtures__/session-profiles.js";
import { createPostgresMemory } from "../../../../memory/postgres-memory.js";

/** A pause whose reads of the host run with no row. */
const inPlace = <T>(reads: () => Promise<T>): Promise<T> => reads();

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

/** A step workflow of a run that runs until a cancel ends it. */
const runningStepWorkflow = DBOS.registerWorkflow(async (): Promise<unknown> => await DBOS.recv("never", 60), {
    name: "run-agent-turn-running-step",
});

/**
 * The run workflow of a test: it keeps its input, which the run agent reads, and waits for the outcome of its run agent.
 * With `runningStepWorkflowId`, it first starts that step as its child, and gives its id in the event `step`.
 */
const runWorkflow = DBOS.registerWorkflow(
    async (input: { readonly runningStepWorkflowId?: string; readonly [field: string]: unknown }): Promise<unknown> => {
        if (input.runningStepWorkflowId !== undefined) {
            const child = await DBOS.startWorkflow(runningStepWorkflow, { workflowID: input.runningStepWorkflowId })();
            await DBOS.setEvent("step", child.workflowID);
        }
        return await DBOS.recv(RUN_AGENT_OUTCOME_TOPIC, 60);
    },
    { name: "run-agent-turn-run" },
);

/** The wait of an ask with a fallback in this file, short, thus a test sees the fallback apply. */
const FALLBACK_SECONDS = 1;
/** The session of the person who launched each run of these tests. */
const LAUNCHER = makeSession({ user: "u-1" });

let rig: DbosTestRig;
let listener: SignalListener;
let workspaceRoot: string;
let current = scriptedModel([]);
/** The view that the port gives the run session. A test of the source profiles sets it, and resets it after. */
let view: ProjectView = EMPTY_PROJECT_VIEW;
const woken: string[] = [];
const kinds = defaultKindRegistry();

/** The provider of the run agent: it gives each request to the scripted model of the current test. */
const provider: ChatProvider = {
    get capabilities() {
        return current.provider.capabilities;
    },
    bind: (binding) => current.provider.bind(binding),
};

const wake = (threadId: string): Promise<void> => {
    woken.push(threadId);
    return Promise.resolve();
};
let watches: ThreadWatches;
let instances: AgentInstances;
/** The pause of a wake turn in the current test. Absent: a failed request fails the turn. */
let pause: LoopOptions["pause"];
/** Present while the host refuses the credential of the run. */
let suspension: { readonly renewed: Promise<void>; readonly onRefusal: () => void } | undefined;

/** Each file that the host got, and how many it had at each embedding call. */
const hostWrites: SessionFileWrite[] = [];
const hostWritesAtEmbed: number[] = [];

const services = testCatalogServices(createInMemoryCatalog());

/** The project view of the host, which refuses the credential of the run while it is suspended. */
function viewOfHost(): ResultAsync<ProjectView, ProjectViewFailure> {
    if (suspension === undefined) return okAsync(view);
    suspension.onRefusal();
    return errAsync({ kind: "port_failed", cause: new CredentialRefused("the mandate is suspended") });
}

// DBOS takes a registration only before the launch, thus the deps read the rig of the file when a turn runs.
const turns = registerRunAgentTurns({
    get pool() {
        return rig.pool;
    },
    get memory() {
        return createPostgresMemory({ pool: rig.pool });
    },
    kinds,
    get watches() {
        return watches;
    },
    get instances() {
        return instances;
    },
    wake,
    askFallbackSeconds: FALLBACK_SECONDS,
    provider,
    embedding: {
        dimensions: 3,
        embed: (texts) => {
            hostWritesAtEmbed.push(hostWrites.length);
            return okAsync(texts.map(() => [0, 0, 0]));
        },
    },
    syncSessionFile: (write) => {
        hostWrites.push(write);
        return okAsync(undefined);
    },
    model: "claude-test",
    services: {
        ...services,
        catalogs: {
            for: (owner, session) => {
                if (suspension !== undefined) {
                    suspension.onRefusal();
                    throw new CredentialRefused("the mandate is suspended");
                }
                return services.catalogs.for(owner, session);
            },
        },
    },
    get workspaceFs() {
        return { ...makeFakeWorkspaceFs(), readAccess: { ...readAccessOver(workspaceRoot), view: viewOfHost } };
    },
    resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
    pauseOf: () => ({
        afterFailure: async (failure, attempt, signal = new AbortController().signal) => await pause?.(failure, attempt, signal),
        inPlace,
        waitOut: async () => {
            const waited = suspension !== undefined;
            await suspension?.renewed;
            return waited;
        },
    }),
});

beforeAll(async () => {
    rig = await setupDbosForTests("run_agent_turn");
    listener = createSignalListener(rig.pool, { fallbackMs: 200 });
    workspaceRoot = await mkdtemp(join(tmpdir(), "cortex-run-agent-turn-"));
    watches = createThreadWatches(() => listener);
    instances = createAgentInstances({ pool: rig.pool, kinds, watches, wake, stillRuns: () => Promise.resolve(false) });
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await listener.close();
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

const FIXED: RunnerBrief = { goal: "Rank the DE genes of treated against control.", matters: ["The FDR cut."], limits: [], latitude: "fixed" };
const ADAPT: RunnerBrief = { ...FIXED, latitude: "adapt", limits: ["Keep the design formula."] };

type RunCase = { readonly runId: string; readonly analysisId: string; readonly chat: string; readonly runThreadId: string };

/** A run with its run agent, a chat that subscribes with `wake`, and the run workflow that waits for the outcome. */
async function runOf(
    brief: RunnerBrief,
    options: {
        readonly synthesisEnabled?: boolean;
        readonly runMode?: "plan" | "adhoc";
        readonly reusedStepRunById?: Readonly<Record<string, string>>;
        /** A second step, independent of T2S1. */
        readonly secondStep?: string;
        /** A step whose workflow runs as a child of the run. */
        readonly runningStep?: string;
    } = {},
): Promise<RunCase> {
    // The handle of a run agent takes the hex digits of its run id.
    const runId = randomUUID();
    const analysisId = `a-${runId}`;
    const chat = `chat-${runId}`;
    unwrapOrThrow(await upsertAnalysis(rig.pool, analysisId));
    await rig.pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, $2, 'u-1')", [chat, analysisId]);
    unwrapOrThrow(await insertRun(rig.pool, { runId, analysisId, planId: null, workflowName: "executeAnalysis", userId: "u-1" }));
    unwrapOrThrow(await withTransaction(rig.pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })));
    unwrapOrThrow(await subscribeThread(rig.pool, { runId, threadId: chat, mode: "wake" }));
    const step = {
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
    };
    await DBOS.startWorkflow(runWorkflow, { workflowID: runId })({
        analysisId,
        planSummary: "A DE analysis of treated against control.",
        steps: [{ id: "T2S1", depends_on: [] }, ...(options.secondStep === undefined ? [] : [{ id: options.secondStep, depends_on: [] }])],
        planStepById: options.secondStep === undefined ? { T2S1: step } : { T2S1: step, [options.secondStep]: { ...step, id: options.secondStep } },
        setup: testRunSetup(),
        runnerBrief: brief,
        synthesisEnabled: options.synthesisEnabled ?? true,
        runMode: options.runMode,
        runningStepWorkflowId: options.runningStep === undefined ? undefined : `${runId}-${options.runningStep}`,
        reusedStepRunById: options.reusedStepRunById,
        runSession: {
            identity: { user: "u-1", org: "org-1" },
            scope: { kind: "analysis", analysisId, projectId: "p1", threadId: chat },
            provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
            runFrame: { runId },
            auth: makeLocalAuth(),
        },
    });
    return { runId, analysisId, chat, runThreadId: runAgentThreadIdOf(runId) };
}

/** Put one item of the run workflow into the inbox of the run agent. */
async function putRunItem(run: RunCase, kind: string, payload: Record<string, unknown>): Promise<void> {
    unwrapOrThrow(
        await putItem(rig.pool, kinds.itemOf(kind, { threadId: run.runThreadId, source: `run:${run.runId}`, payload: { runId: run.runId, ...payload } })),
    );
}

async function stepsEnded(run: RunCase, completed: readonly string[]): Promise<void> {
    await putRunItem(run, "run.steps.ended", {
        completed: [...completed],
        failed: [],
        synthesis: true,
        summaries: completed.length > 0,
        methods: "",
    });
}

/** Start one wake turn of the run agent over a script, and give its workflow id. */
async function wakeTurn(run: RunCase, script: readonly ScriptStep[]): Promise<string> {
    current = scriptedModel(script);
    const turnId = `turn-${randomUUID()}`;
    await turns.start({ threadId: run.runThreadId, turnId, analysisId: run.analysisId });
    return turnId;
}

async function outcomeOf(run: RunCase): Promise<RunAgentOutcome> {
    return RunAgentOutcomeSchema.parse(await DBOS.retrieveWorkflow(run.runId).getResult());
}

/** The text of each tool result of a request, by the id of its call. */
function toolResultsOf(call: LanguageModelV4CallOptions | undefined): Record<string, string> {
    const parts = (call?.prompt ?? []).flatMap((message) => (message.role === "tool" ? message.content : []));
    return Object.fromEntries(parts.flatMap((part) => (part.type === "tool-result" ? [[part.toolCallId, JSON.stringify(part.output)]] : [])));
}

function promptTextOf(call: LanguageModelV4CallOptions | undefined): string {
    return JSON.stringify(call?.prompt ?? []);
}

async function decisionKinds(runId: string): Promise<string[]> {
    return unwrapOrThrow(await decisionsOf(rig.pool, runId)).map((row) => row.kind);
}

async function itemsOf(threadId: string): Promise<{ kind: string; wake: boolean; payload: Record<string, unknown> }[]> {
    const { rows } = await rig.pool.query<{ kind: string; wake: boolean; payload: Record<string, unknown> }>(
        "SELECT kind, wake, payload FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY seq",
        [threadId],
    );
    return rows;
}

async function runOutcomeColumn(runThreadId: string): Promise<string | null> {
    const { rows } = await rig.pool.query<{ run_outcome: string | null }>("SELECT run_outcome FROM cortex_analysis_threads WHERE thread_id = $1", [
        runThreadId,
    ]);
    return rows[0]?.run_outcome ?? null;
}

/** A step instance of the run whose turn runs now, optionally with an open ask. */
async function runningStep(run: RunCase, stepId: string, askId?: string): Promise<string> {
    const step = unwrapOrThrow(await startStepInstance(rig.pool, { runThreadId: run.runThreadId, stepId }));
    await rig.pool.query(
        "UPDATE cortex_analysis_threads SET active_turn_id = $2, active_turn_claimed_at = clock_timestamp(), pending_ask_id = $3, pending_ask_question = $4 WHERE thread_id = $1",
        [step.threadId, `${run.runId}-${stepId}`, askId ?? null, askId === undefined ? null : "Which column holds the batch?"],
    );
    return step.threadId;
}

describe("the wake turn of a run agent", () => {
    it("is live, with no record yet, in a read with no cursor and in a read from the start of the thread", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.reported", { stepId: "T2S1", reason: "The input has no batch column." });
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => (release = resolve));
        let asked: () => void = () => undefined;
        const request = new Promise<void>((resolve) => (asked = resolve));
        const turnId = await wakeTurn(run, [
            async () => {
                asked();
                await released;
                return reply([text("Noted.")]);
            },
        ]);
        await request;
        const signal = AbortSignal.timeout(10_000);
        const start = { turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 };
        const started = async (read: AsyncGenerator<ThreadEvent>): Promise<string | undefined> => {
            for await (const event of read) if (event.type === "turn-started") return event.turnId;
            return undefined;
        };
        try {
            const { rows } = await rig.pool.query("SELECT 1 FROM cortex_thread_turns WHERE thread_id = $1", [run.runThreadId]);
            expect(rows).toEqual([]);
            // The turn waits for its reply until both reads gave its start.
            expect(await started(readThread({ pool: rig.pool, kinds, watches }, run.runThreadId, { signal }))).toBe(turnId);
            expect(await started(readThread({ pool: rig.pool, kinds, watches }, run.runThreadId, { after: start, signal }))).toBe(turnId);
        } finally {
            release();
        }
        await DBOS.retrieveWorkflow(turnId).getResult();
    });

    it("takes a step report during the run with no outcome, and ends the run with report after the steps ended", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.reported", { stepId: "T2S1", reason: "The input has no batch column." });

        await DBOS.retrieveWorkflow(await wakeTurn(run, [reply([text("Noted. T2S1 stops.")])])).getResult();

        expect(promptTextOf(current.calls[0])).toContain("The step T2S1 reported a blocker: The input has no batch column.");
        expect(await runOutcomeColumn(run.runThreadId)).toBeNull();

        await stepsEnded(run, []);
        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [callTools(toolCall("r1", "report", { reason: "No step completed: T2S1 had no batch column." }))]),
        ).getResult();

        expect(await outcomeOf(run)).toMatchObject({ status: "reported", reason: "No step completed: T2S1 had no batch column." });
        expect(await runOutcomeColumn(run.runThreadId)).toBe("reported");
        expect(await decisionKinds(run.runId)).toEqual(["run_report"]);
    });

    it("gives two runs byte-identical system prompts, and puts the brief of each run into its seed", async () => {
        const fixed = await runOf(FIXED);
        const adapt = await runOf(ADAPT);
        await putRunItem(fixed, "step.failed", { stepId: "T2S1", error: "boom" });
        await putRunItem(adapt, "step.failed", { stepId: "T2S1", error: "boom" });

        await DBOS.retrieveWorkflow(await wakeTurn(fixed, [reply([text("Seen.")])])).getResult();
        const first = current.calls[0];
        await DBOS.retrieveWorkflow(await wakeTurn(adapt, [reply([text("Seen.")])])).getResult();
        const second = current.calls[0];

        expect(JSON.stringify(first?.prompt[0])).toBe(JSON.stringify(second?.prompt[0]));
        expect(promptTextOf(first)).toContain("Latitude: fixed");
        expect(promptTextOf(second)).toContain("Latitude: adapt");
        expect(promptTextOf(second)).toContain(runAgentHandleOf(adapt.runId));
    });

    it("orients its seed with the profiles of the sources of the view of the run", async () => {
        const run = await runOf(FIXED);
        const indexRootId = `src-${run.runId}`;
        await completeProfileOfSource(rig.pool, indexRootId, sourceProfileResult(indexRootId, 7));
        await putRunItem(run, "step.failed", { stepId: "T2S1", error: "boom" });

        view = viewOfSources([{ indexRootId, name: "Reads" }]);
        try {
            await DBOS.retrieveWorkflow(await wakeTurn(run, [reply([text("Seen.")])])).getResult();
        } finally {
            view = EMPTY_PROJECT_VIEW;
        }

        const prompt = promptTextOf(current.calls[0]);
        expect(prompt).toContain(`Index root /project/${indexRootId}`);
        expect(prompt).toContain(`The study of ${indexRootId}.`);
        expect(prompt).not.toContain("The data profile is not ready.");
    });

    it("refuses a departure under fixed, a message to a step that the plan does not have, and an outcome before the steps ended, and records no decision", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.failed", { stepId: "T2S1", error: "boom" });
        const departure = { setting: "FDR", value: "0.1", reason: "More genes pass.", clause: "The FDR cut." };

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(
                    toolCall("d1", "send_to_agent", { to: "T2S1", message: "Use FDR 0.1.", departure }),
                    toolCall("n1", "send_to_agent", { to: "T9S9", message: "Hello." }),
                    toolCall("r1", "report", { reason: "Nothing to synthesize." }),
                ),
                reply([text("Done.")]),
            ]),
        ).getResult();

        const results = toolResultsOf(current.calls[1]);
        expect(results.d1).toContain("The latitude of this run is fixed");
        expect(results.n1).toContain("No step of this run has the id T9S9");
        expect(results.r1).toContain("Steps of the run still run");
        expect(await decisionKinds(run.runId)).toEqual([]);
    });

    it("sends an answer and a departure to a running step under adapt, and records both decisions", async () => {
        const run = await runOf(ADAPT);
        const stepThread = await runningStep(run, "T2S1", "ask-1");
        await putRunItem(run, "step.failed", { stepId: "T9S9", error: "boom" });
        const departure = { setting: "FDR", value: "0.1", reason: "Few genes pass at 0.05.", clause: "The FDR cut." };

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("d1", "send_to_agent", { to: "T2S1", message: "Use the column batch_id, and FDR 0.1.", departure })),
                reply([text("Done.")]),
            ]),
        ).getResult();

        expect(toolResultsOf(current.calls[1]).d1).toContain("answer_sent");
        expect(await decisionKinds(run.runId)).toEqual(["step_ask_answered", "departure"]);
        const answer = (await itemsOf(stepThread)).find((item) => item.kind === "agent.answer");
        expect(answer?.payload).toMatchObject({ askId: "ask-1", from: runAgentHandleOf(run.runId) });
        expect(answer?.payload.text).toContain("Departure: FDR = 0.1");
    });
});

describe("a message to a step that did not start", () => {
    it("waits in the inbox of the step, and the claim of the step at its start takes it", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.failed", { stepId: "T9S9", error: "boom" });

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("q1", "send_to_agent", { to: "T2S1", message: "Also write run_canary.txt with the text STEER-R1." })),
                reply([text("Queued.")]),
            ]),
        ).getResult();

        expect(toolResultsOf(current.calls[1]).q1).toContain("queued_for_start");
        const stepThread = stepThreadIdOf(run.runThreadId, "T2S1");
        expect((await itemsOf(stepThread)).map((item) => [item.kind, item.payload.from, item.payload.text])).toEqual([
            ["agent.message", runAgentHandleOf(run.runId), "Also write run_canary.txt with the text STEER-R1."],
        ]);

        unwrapOrThrow(await startStepInstance(rig.pool, { runThreadId: run.runThreadId, stepId: "T2S1" }));
        const begun = await instances.beginTurn(stepThread, `${run.runId}-T2S1`);
        expect(JSON.stringify(begun.items)).toContain("STEER-R1");
    });

    it("watches the start of a step that did not start, and does not watch the start of a step that started", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.failed", { stepId: "T9S9", error: "boom" });

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("w1", "watch", { step: "T2S1", event: "started" }), toolCall("w2", "watch", { step: "T9S9", event: "started" })),
                reply([text("Watching.")]),
            ]),
        ).getResult();

        const results = toolResultsOf(current.calls[1]);
        expect(results.w1).toContain('"watching":true');
        expect(results.w2).toContain("No step of this run has the id T9S9");
        expect(unwrapOrThrow(await stepWatchersOf(rig.pool, { runId: run.runId, stepId: "T2S1", event: "started" }))).toEqual([run.runThreadId]);

        const started = await runOf(FIXED);
        await runningStep(started, "T2S1");
        await putRunItem(started, "step.failed", { stepId: "T9S9", error: "boom" });
        await DBOS.retrieveWorkflow(
            await wakeTurn(started, [callTools(toolCall("w3", "watch", { step: "T2S1", event: "started" })), reply([text("Seen.")])]),
        ).getResult();

        expect(toolResultsOf(current.calls[1]).w3).toContain("The step started already.");
        expect(unwrapOrThrow(await stepWatchersOf(rig.pool, { runId: started.runId, stepId: "T2S1", event: "started" }))).toEqual([]);
    });
});

describe("the ask of a run agent", () => {
    it("keeps the ask on the thread of the run agent, puts nothing into the chat, and applies the fallback when nobody answers", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.reported", { stepId: "T2S1", reason: "Which organism?" });

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("a1", "ask", { question: "Which organism is the data from?", fallback: { kind: "accept_blocker" } })),
                reply([text("The step stops.")]),
            ]),
        ).getResult();

        expect((await itemsOf(run.chat)).filter((item) => item.kind === "agent.ask")).toEqual([]);
        expect(woken).not.toContain(run.chat);
        expect(toolResultsOf(current.calls[1]).a1).toContain("the fallback applies");
        expect(await decisionKinds(run.runId)).toEqual(["run_ask_fallback", "fallback_applied", "blocker_accepted"]);
        const { rows } = await rig.pool.query("SELECT pending_ask_id FROM cortex_analysis_threads WHERE thread_id = $1", [run.runThreadId]);
        expect(rows).toEqual([{ pending_ask_id: null }]);
    });

    it("waits past the deadline for an ask with no fallback, refuses the answer of another person, and takes the answer of the launcher", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.reported", { stepId: "T2S1", reason: "Which organism?" });
        const turnId = await wakeTurn(run, [
            callTools(toolCall("a1", "ask", { question: "Which organism is the data from?" })),
            reply([text("Mouse, thus the step runs again.")]),
        ]);

        let askId: string | undefined;
        for (let tries = 0; askId === undefined && tries < 100; tries += 1) {
            const { rows } = await rig.pool.query<{ pending_ask_id: string | null }>(
                "SELECT pending_ask_id FROM cortex_analysis_threads WHERE thread_id = $1",
                [run.runThreadId],
            );
            askId = rows[0]?.pending_ask_id ?? undefined;
            if (askId === undefined) await sleep(50);
        }
        if (askId === undefined) throw new Error("the run agent did not ask");
        await sleep((FALLBACK_SECONDS + 1) * 1000);

        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("PENDING");
        expect(await decisionKinds(run.runId)).toEqual(["run_ask_hard"]);

        // Only the launcher answers: the answer of another person is refused, and the ask stays open.
        const other = makeSession({ user: "u-2" });
        expect(
            unwrapOrThrow(await answerRunAsk(rig.pool, kinds, { session: other, runId: run.runId, askId, reply: { kind: "answer", text: "Rat." } })),
        ).toEqual({ kind: "refused" });
        const { rows: stillOpen } = await rig.pool.query<{ pending_ask_id: string | null }>(
            "SELECT pending_ask_id FROM cortex_analysis_threads WHERE thread_id = $1",
            [run.runThreadId],
        );
        expect(stillOpen[0]?.pending_ask_id).toBe(askId);
        expect(await decisionKinds(run.runId)).toEqual(["run_ask_hard"]);

        const answered = unwrapOrThrow(
            await answerRunAsk(rig.pool, kinds, { session: LAUNCHER, runId: run.runId, askId, reply: { kind: "answer", text: "Mouse." } }),
        );
        const later = unwrapOrThrow(
            await answerRunAsk(rig.pool, kinds, { session: LAUNCHER, runId: run.runId, askId, reply: { kind: "answer", text: "Human." } }),
        );
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(answered).toEqual({ kind: "applied", text: "Mouse." });
        expect(later).toEqual({ kind: "already_answered" });
        expect(toolResultsOf(current.calls[1]).a1).toContain("Mouse.");
        expect(await decisionKinds(run.runId)).toEqual(["run_ask_hard", "answered_by_person"]);
    }, 20_000);

    it("gives the open ask with its options to a host, and applies the fallback when the person accepts it", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.reported", { stepId: "T2S1", reason: "Which organism?" });
        const options = [
            { id: "a", label: "Human" },
            { id: "b", label: "Mouse" },
        ];
        const turnId = await wakeTurn(run, [
            callTools(toolCall("a1", "ask", { question: "Which organism is the data from?", options, fallback: { kind: "option", option: "a" } })),
            reply([text("Human, thus the step runs on.")]),
        ]);

        let open: RunAsk[] = [];
        for (let tries = 0; open.length === 0 && tries < 100; tries += 1) {
            open = unwrapOrThrow(await openRunAsksOf(rig.pool, run.analysisId));
            if (open.length === 0) await sleep(50);
        }
        const [ask] = open;
        if (ask === undefined) throw new Error("the run agent did not ask");
        expect(ask).toMatchObject({
            runId: run.runId,
            handle: runAgentHandleOf(run.runId),
            question: "Which organism is the data from?",
            options,
            fallback: "Human",
            fallbackOption: "a",
        });

        const wrong = unwrapOrThrow(
            await answerRunAsk(rig.pool, kinds, { session: LAUNCHER, runId: run.runId, askId: ask.askId, reply: { kind: "option", id: "z" } }),
        );
        expect(wrong).toEqual({ kind: "invalid", error: "The ask has no option z." });
        unwrapOrThrow(await answerRunAsk(rig.pool, kinds, { session: LAUNCHER, runId: run.runId, askId: ask.askId, reply: { kind: "fallback" } }));
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(toolResultsOf(current.calls[1]).a1).toContain("The user accepted the fallback.");
        expect(toolResultsOf(current.calls[1]).a1).toContain("Human");
        expect(unwrapOrThrow(await decisionsOf(rig.pool, run.runId)).map((decision) => [decision.kind, decision.actor])).toEqual([
            ["run_ask_fallback", "run-agent"],
            ["fallback_applied", "person"],
        ]);
        expect(unwrapOrThrow(await openRunAsksOf(rig.pool, run.analysisId))).toEqual([]);
    });

    it("refuses a fallback with a departure under fixed, and asks nobody", async () => {
        const run = await runOf(FIXED);
        await putRunItem(run, "step.failed", { stepId: "T2S1", error: "boom" });
        const departure = { setting: "organism", value: "mouse", reason: "The gene names look murine.", clause: "none" };

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("a1", "ask", { question: "Which organism?", fallback: { kind: "answer", text: "Mouse.", departure } })),
                reply([text("Done.")]),
            ]),
        ).getResult();

        expect(toolResultsOf(current.calls[1]).a1).toContain("The latitude of this run is fixed");
        expect((await itemsOf(run.chat)).filter((item) => item.kind === "agent.ask")).toEqual([]);
        expect(await decisionKinds(run.runId)).toEqual([]);
    });
});

describe("the reply of a run agent to a chat", () => {
    it("replies to the chat that wrote, with a message that wakes the chat, and refuses a chat that did not write", async () => {
        const run = await runOf(FIXED);
        const handle = chatHandleOf(run.chat);
        unwrapOrThrow(
            await putItem(rig.pool, {
                ...kinds.itemOf("agent.message", {
                    threadId: run.runThreadId,
                    source: `thread:${run.chat}`,
                    payload: {
                        from: handle,
                        to: runAgentHandleOf(run.runId),
                        instance: run.runThreadId,
                        generation: 0,
                        callId: "c-1",
                        text: "Why TMM?",
                        replyTo: run.chat,
                    },
                }),
                wake: true,
            }),
        );

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(
                    toolCall("r1", "send_to_agent", { to: handle, message: "TMM fits the composition bias of the libraries." }),
                    toolCall("r2", "send_to_agent", { to: "chat-00000000", message: "Hello." }),
                ),
                reply([text("Done.")]),
            ]),
        ).getResult();

        expect(toolResultsOf(current.calls[1]).r1).toContain("replied");
        expect(toolResultsOf(current.calls[1]).r2).toContain("No chat with the handle chat-00000000 wrote to you");
        const [replied] = (await itemsOf(run.chat)).filter((item) => item.kind === "agent.message");
        expect(replied).toMatchObject({
            wake: true,
            payload: { from: runAgentHandleOf(run.runId), to: handle, text: "TMM fits the composition bias of the libraries." },
        });
        expect(woken).toContain(run.chat);
    });
});

describe("the outcome of a run agent", () => {
    it.each([
        ["scenario: A synthesis with a line", "Interferon response of treated fibroblasts", "Interferon response of treated fibroblasts"],
        ["scenario: A line that is too long", "a".repeat(101), undefined],
        ["an empty line", "  ", undefined],
        ["no line", undefined, undefined],
    ])("%s", async (_name, aboutLine, sent) => {
        const run = await runOf(FIXED);
        const summaryPath = join(workspaceRoot, stepSummaryPaths(run.runId, "T2S1")[0]);
        await mkdir(dirname(summaryPath), { recursive: true });
        await writeFile(summaryPath, "# T2S1\n\n- 42 DE genes at FDR 0.05.");
        await stepsEnded(run, ["T2S1"]);

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [callTools(toolCall("s1", "submit", { synthesis: { findings: [], limitations: [], aboutLine } }))]),
        ).getResult();

        const outcome = await outcomeOf(run);
        expect(outcome.status).toBe("produced");
        expect(outcome.aboutLine).toBe(sent);
        const kept = await readFile(join(workspaceRoot, `runs/${run.runId}/synthesis.json`), "utf8");
        expect(parseJsonAs(kept, RunSynthesisSchema).aboutLine).toBe(sent);
    });

    it("persists an accepted synthesis with its item and its note, and sends produced", async () => {
        const run = await runOf(FIXED);
        const [relative] = stepSummaryPaths(run.runId, "T2S1");
        const summaryPath = join(workspaceRoot, relative);
        await mkdir(dirname(summaryPath), { recursive: true });
        await writeFile(summaryPath, "# T2S1\n\n- 42 DE genes at FDR 0.05.");
        await stepsEnded(run, ["T2S1"]);
        const synthesis = {
            findings: [],
            limitations: ["One batch."],
        };
        hostWrites.length = 0;
        hostWritesAtEmbed.length = 0;

        await DBOS.retrieveWorkflow(await wakeTurn(run, [callTools(toolCall("s1", "submit", { synthesis }))])).getResult();

        const outcome = await outcomeOf(run);
        expect(outcome).toMatchObject({ status: "produced", synthesisPath: `runs/${run.runId}/synthesis.json`, findings: [] });
        expect(await runOutcomeColumn(run.runThreadId)).toBe("produced");
        const { rows } = await rig.pool.query<{ origin: string; run_id: string; size: number; project_id: string; words: string }>(
            `SELECT i.origin, i.run_id, i.size_bytes::int AS size, p.project_id, n.words
             FROM cortex_outputs i JOIN cortex_analysis_projects p ON p.analysis_id = i.analysis_id
             JOIN cortex_file_notes n ON n.analysis_id = i.analysis_id AND n.path = i.path
             WHERE i.analysis_id = $1 AND i.path = $2`,
            [run.analysisId, `runs/${run.runId}/synthesis.json`],
        );
        const { size } = await stat(join(workspaceRoot, `runs/${run.runId}/synthesis.json`));
        expect(rows).toMatchObject([{ origin: "run", run_id: run.runId, size, project_id: "p1" }]);
        expect(rows[0]?.words).toContain("One batch.");
        // The host has the file before the embedding call, thus a cancel in that call loses no synthesis.
        const content = await readFile(join(workspaceRoot, `runs/${run.runId}/synthesis.json`));
        expect(hostWrites).toMatchObject([
            {
                owner: { kind: "run", runId: run.runId },
                path: `runs/${run.runId}/synthesis.json`,
                hash: computeSha256(content),
                size,
                session: { runFrame: { runId: run.runId } },
            },
        ]);
        expect(Buffer.from(hostWrites[0]?.content ?? [])).toEqual(content);
        expect(hostWritesAtEmbed).toEqual([1]);
    });

    it("gives a turn with no outcome after the steps ended its salvage, then sends failed", async () => {
        const run = await runOf(FIXED);
        await stepsEnded(run, []);

        await DBOS.retrieveWorkflow(await wakeTurn(run, [reply([text("All done.")]), reply([text("Still done.")])])).getResult();

        expect(promptTextOf(current.calls[1])).toContain("you ended your turn with no outcome");
        expect(await outcomeOf(run)).toMatchObject({ status: "failed", reason: "The synthesis turn and its salvage ended with no submit and no report." });
    });

    it("fails the run when its turn fails: it ends the open ask of a step with an error and sends failed", async () => {
        const run = await runOf(FIXED);
        const stepThread = await runningStep(run, "T2S1", "ask-2");
        await putRunItem(run, "step.failed", { stepId: "T9S9", error: "boom" });
        const failure = new APICallError({
            message: "bad request",
            url: "https://model.test/v1/messages",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
        });

        const turnId = await wakeTurn(run, [{ fail: failure }]);
        await expect(DBOS.retrieveWorkflow(turnId).getResult()).rejects.toThrow();

        expect(await outcomeOf(run)).toMatchObject({ status: "failed" });
        expect(await runOutcomeColumn(run.runThreadId)).toBe("failed");
        const answer = (await itemsOf(stepThread)).find((item) => item.kind === "agent.answer");
        expect(answer?.payload).toMatchObject({ askId: "ask-2" });
        expect(typeof answer?.payload.error).toBe("string");
    });

    it("marks the failure of the run before it cancels a running step, thus the run sees the failure at the end of its steps", async () => {
        const run = await runOf(FIXED, { runningStep: "T2S1" });
        await putRunItem(run, "step.failed", { stepId: "T9S9", error: "boom" });
        const stepWorkflowId = await DBOS.getEvent<string>(run.runId, "step", 10);
        if (stepWorkflowId === null) throw new Error("the run started no step");
        const markAtCancel: (string | null)[] = [];
        const cancel = DBOS.cancelWorkflows.bind(DBOS);
        const spy = spyOn(DBOS, "cancelWorkflows").mockImplementation(async (workflowIDs, options) => {
            markAtCancel.push(await runOutcomeColumn(run.runThreadId));
            return await cancel(workflowIDs, options);
        });
        try {
            const failure = new APICallError({
                message: "bad request",
                url: "https://model.test/v1/messages",
                requestBodyValues: {},
                statusCode: 400,
                isRetryable: false,
            });
            const turnId = await wakeTurn(run, [{ fail: failure }]);
            await expect(DBOS.retrieveWorkflow(turnId).getResult()).rejects.toThrow();
        } finally {
            spy.mockRestore();
        }

        expect(markAtCancel).toEqual(["failed"]);
        expect((await DBOS.getWorkflowStatus(stepWorkflowId))?.status).toBe("CANCELLED");
    });

    it("sends the outcome when the cleanup of a failed turn fails, and the turn keeps its own error", async () => {
        const run = await runOf(FIXED);
        await runningStep(run, "T2S1", "ask-3");
        await putRunItem(run, "step.failed", { stepId: "T9S9", error: "boom" });
        // Postgres refuses NUL in the jsonb payload of the answer to the open ask, thus the cleanup fails.
        const failure = new APICallError({
            message: "bad\u0000 request",
            url: "https://model.test/v1/messages",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
        });

        const turnId = await wakeTurn(run, [{ fail: failure }]);
        await expect(DBOS.retrieveWorkflow(turnId).getResult()).rejects.toThrow("bad");

        expect(await outcomeOf(run)).toMatchObject({ status: "failed" });
        expect(await runOutcomeColumn(run.runThreadId)).toBe("failed");
    });

    it("ends a no-synthesis run with report, and the report gives the result of the step", async () => {
        const run = await runOf(FIXED, { synthesisEnabled: false });
        await putRunItem(run, "run.steps.ended", { completed: ["T2S1"], failed: [], synthesis: false, summaries: true, methods: "" });
        const reason = "T2S1 completed: 42 DE genes. The summary is at runs/x/T2S1/summary.md.";

        await DBOS.retrieveWorkflow(await wakeTurn(run, [callTools(toolCall("r1", "report", { reason }))])).getResult();

        expect(promptTextOf(current.calls[0])).toContain("This run has no synthesis. End the run with report");
        expect(promptTextOf(current.calls[0])).toContain("## The plan (no synthesis)");
        expect(await outcomeOf(run)).toMatchObject({ status: "reported", reason });
    });

    it("instructs an ad hoc run with synthesis enabled to write a short synthesis, persists it on submit, and folds its findings into memory", async () => {
        const run = await runOf(FIXED, { synthesisEnabled: true, runMode: "adhoc" });
        const [relative] = stepSummaryPaths(run.runId, "T2S1");
        const summaryPath = join(workspaceRoot, relative);
        await mkdir(dirname(summaryPath), { recursive: true });
        await writeFile(summaryPath, "# T2S1\n\n- STAT1 is elevated 2.4-fold (FDR 0.004) in responders.");
        await putRunItem(run, "run.steps.ended", { completed: ["T2S1"], failed: [], synthesis: true, runMode: "adhoc", summaries: true, methods: "" });
        const dePath = `runs/${run.runId}/T2S1/output/de.tsv`;
        const plotPath = `runs/${run.runId}/T2S1/output/stat1.png`;
        for (const path of [dePath, plotPath]) await seedStepItem(rig.pool, run.analysisId, path);
        const synthesis = {
            findings: [
                {
                    title: "STAT1 elevated in responders",
                    description: "STAT1 increases 2.4-fold (FDR 0.004) across responder samples.",
                    verdict: "supported" as const,
                    confidence: "high" as const,
                    confirmation: "DESeq2 FDR 0.004 in responder contrast",
                    stepId: "T2S1",
                    references: [],
                    files: [dePath],
                    deliverables: [plotPath],
                },
            ],
            limitations: ["Single ad hoc contrast."],
        };

        await DBOS.retrieveWorkflow(await wakeTurn(run, [callTools(toolCall("s1", "submit", { synthesis }))])).getResult();

        expect(promptTextOf(current.calls[0])).toContain("## The plan (ad hoc run — write a short synthesis)");
        expect(promptTextOf(current.calls[0])).toContain("short synthesis");
        expect(await outcomeOf(run)).toMatchObject({ status: "produced", synthesisPath: `runs/${run.runId}/synthesis.json` });

        const memory = createPostgresMemory({ pool: rig.pool });
        const folded = unwrapOrThrow(
            await memory.write({
                scope: { kind: "analysis", analysisId: run.analysisId },
                draft: { kind: "run-ended", runId: run.runId, synthesis: { runId: run.runId, ...synthesis } },
                author: { kind: "agent", id: "run-agent", runId: run.runId },
                callKey: `run-fold:${run.runId}`,
            }),
        );
        expect(folded.accepted).toBe(true);
        const evidence = unwrapOrThrow(
            await memory.readView({
                view: "evidence",
                scope: { kind: "analysis", analysisId: run.analysisId },
                viewer: { userId: "u-1" },
            }),
        );
        expect(evidence.confirmedFindings.map((finding) => finding.title)).toContain("STAT1 elevated in responders");
    });
});

describe("the synthesis of a run that a retry continued", () => {
    it("reads the summary of a reused step from its run, and admits only the files of the reused step", async () => {
        const sourceRunId = randomUUID();
        const run = await runOf(FIXED, { reusedStepRunById: { T2S1: sourceRunId } });
        const [relative] = stepSummaryPaths(sourceRunId, "T2S1");
        await mkdir(dirname(join(workspaceRoot, relative)), { recursive: true });
        await writeFile(join(workspaceRoot, relative), "# T2S1\n\n- STAT1 is elevated 2.4-fold (FDR 0.004) in responders.");
        await stepsEnded(run, ["T2S1"]);
        const reusedFile = `runs/${sourceRunId}/T2S1/output/de.tsv`;
        const otherFile = `runs/${sourceRunId}/T2S9/output/partial.tsv`;
        for (const path of [reusedFile, otherFile]) await seedStepItem(rig.pool, run.analysisId, path);
        const synthesisCiting = (file: string) => ({
            findings: [
                {
                    title: "STAT1 elevated in responders",
                    description: "STAT1 increases 2.4-fold (FDR 0.004) across responder samples.",
                    verdict: "supported" as const,
                    confidence: "high" as const,
                    confirmation: "DESeq2 FDR 0.004 in responder contrast",
                    stepId: "T2S1",
                    references: [],
                    files: [file],
                    deliverables: [],
                },
            ],
            limitations: ["One contrast."],
        });

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("s1", "submit", { synthesis: synthesisCiting(otherFile) })),
                callTools(toolCall("s2", "submit", { synthesis: synthesisCiting(reusedFile) })),
            ]),
        ).getResult();

        expect(toolResultsOf(current.calls[1]).s1).toContain(`files entry \\"${otherFile}\\" is no file of this run`);
        expect(await outcomeOf(run)).toMatchObject({ status: "produced", synthesisPath: `runs/${run.runId}/synthesis.json` });
    });
});

describe("the known files of a run that a retry continued", () => {
    it("refuses a file that the fresh step did not write, and admits the file that it wrote, with no embedding of either", async () => {
        const sourceRunId = randomUUID();
        const run = await runOf(FIXED, { reusedStepRunById: { T2S1: sourceRunId }, secondStep: "T2S2" });
        const summaries: ReadonlyArray<readonly [string, string]> = [
            [sourceRunId, "T2S1"],
            [run.runId, "T2S2"],
        ];
        for (const [runId, stepId] of summaries) {
            const [relative] = stepSummaryPaths(runId, stepId);
            await mkdir(dirname(join(workspaceRoot, relative)), { recursive: true });
            await writeFile(join(workspaceRoot, relative), `# ${stepId}\n\n- STAT1 is elevated 2.4-fold (FDR 0.004) in responders.`);
        }
        await stepsEnded(run, ["T2S1", "T2S2"]);
        const freshFile = `runs/${run.runId}/T2S2/output/de.tsv`;
        await seedStepItem(rig.pool, run.analysisId, `runs/${sourceRunId}/T2S1/output/de.tsv`);
        await seedStepItem(rig.pool, run.analysisId, freshFile);
        const synthesisCiting = (file: string) => ({
            findings: [
                {
                    title: "STAT1 elevated in responders",
                    description: "STAT1 increases 2.4-fold (FDR 0.004) across responder samples.",
                    verdict: "supported" as const,
                    confidence: "high" as const,
                    confirmation: "DESeq2 FDR 0.004 in responder contrast",
                    stepId: "T2S2",
                    references: [],
                    files: [file],
                    deliverables: [],
                },
            ],
            limitations: ["One contrast."],
        });

        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("s1", "submit", { synthesis: synthesisCiting(`runs/${run.runId}/T2S2/output/absent.tsv`) })),
                callTools(toolCall("s2", "submit", { synthesis: synthesisCiting(freshFile) })),
            ]),
        ).getResult();

        expect(toolResultsOf(current.calls[1]).s1).toContain("is no file of this run");

        expect(await outcomeOf(run)).toMatchObject({ status: "produced" });
    });
});

describe("a paused turn of the run agent", () => {
    it("keeps the run running while the turn waits, and the turn ends the run after the resume", async () => {
        const run = await runOf(FIXED);
        await stepsEnded(run, []);
        const failure = new APICallError({
            message: "overloaded",
            url: "https://model.test/v1/messages",
            requestBodyValues: {},
            statusCode: 529,
            isRetryable: true,
        });
        const paused = Promise.withResolvers<"paused">();
        const resumed = Promise.withResolvers<"resume">();
        pause = () => {
            paused.resolve("paused");
            return resumed.promise;
        };

        try {
            const turnId = await wakeTurn(run, [{ fail: failure }, callTools(toolCall("r1", "report", { reason: "No step completed." }))]);
            await paused.promise;

            expect((await DBOS.getWorkflowStatus(run.runId))?.status).toBe("PENDING");
            expect(await runOutcomeColumn(run.runThreadId)).toBeNull();

            resumed.resolve("resume");
            await DBOS.retrieveWorkflow(turnId).getResult();
        } finally {
            pause = undefined;
        }

        expect(await outcomeOf(run)).toMatchObject({ status: "reported", reason: "No step completed." });
    });
});

describe("a turn of the run agent that starts under a suspended credential", () => {
    it("waits for the renewal at its first read of the project view, and then ends the run", async () => {
        const run = await runOf(FIXED);
        await stepsEnded(run, []);
        const refused = Promise.withResolvers<undefined>();
        const renewed = Promise.withResolvers<undefined>();
        suspension = {
            renewed: renewed.promise.then(() => {
                suspension = undefined;
            }),
            onRefusal: () => refused.resolve(undefined),
        };

        try {
            const turnId = await wakeTurn(run, [callTools(toolCall("r1", "report", { reason: "No step completed." }))]);
            await refused.promise;
            expect(current.calls).toHaveLength(0);
            renewed.resolve(undefined);
            await DBOS.retrieveWorkflow(turnId).getResult();
        } finally {
            suspension = undefined;
        }

        expect(await outcomeOf(run)).toMatchObject({ status: "reported", reason: "No step completed." });
    });
});

describe("a recovered turn of the run agent", () => {
    it("waits for the renewal of a refused credential, and then ends the run", async () => {
        const run = await runOf(FIXED);
        await stepsEnded(run, []);
        const failure = new APICallError({
            message: "Payment Required",
            url: "https://model.test/v1/messages",
            requestBodyValues: {},
            statusCode: 402,
            isRetryable: false,
        });
        const paused = Promise.withResolvers<undefined>();
        const renewed = Promise.withResolvers<undefined>();
        let executions = 0;
        pause = () => {
            executions += 1;
            paused.resolve(undefined);
            // The process of the first execution stops in its pause.
            return executions === 1 ? new Promise<never>(() => undefined) : Promise.resolve("resume");
        };

        try {
            const turnId = await wakeTurn(run, [{ fail: failure }, callTools(toolCall("r1", "report", { reason: "No step completed." }))]);
            await paused.promise;
            const refused = Promise.withResolvers<undefined>();
            suspension = {
                renewed: renewed.promise.then(() => {
                    suspension = undefined;
                }),
                onRefusal: () => refused.resolve(undefined),
            };
            await DBOS.resumeWorkflow(turnId);
            await refused.promise;
            expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("PENDING");
            expect(await runOutcomeColumn(run.runThreadId)).toBeNull();
            expect(executions).toBe(1);

            renewed.resolve(undefined);
            await DBOS.retrieveWorkflow(turnId).getResult();
        } finally {
            pause = undefined;
            suspension = undefined;
        }

        expect(await outcomeOf(run)).toMatchObject({ status: "reported", reason: "No step completed." });
    });
});

describe("the ask of a step instance", () => {
    it("waits for the run agent, and gives the answer of its send_to_agent to the step", async () => {
        const run = await runOf(ADAPT);
        const stepThread = await runningStep(run, "T2S1");
        const row = unwrapOrThrow(await readInstance(rig.pool, stepThread));
        if (row === null) throw new Error("the step instance was not made");
        // The turn of the step is the row that runningStep claimed, and no workflow holds it here.
        const stepInstances = createAgentInstances({ pool: rig.pool, kinds, watches, wake, stillRuns: () => Promise.resolve(true) });
        const ask = stepInstances
            .toolsFor(row, { turnId: `${run.runId}-T2S1`, generation: 1, step: { runId: run.runId, stepId: "T2S1", latitude: "adapt" } })
            .find((tool) => tool.id === "ask");
        if (ask === undefined) throw new Error("the step has no ask");

        const answered = ask.execute(
            { question: "Which column holds the batch?" },
            {
                by: { model: "test-model" },
                invocationId: "q1",
                session: makeSession({
                    scope: { kind: "analysis", analysisId: run.analysisId, projectId: "p1", threadId: stepThread },
                    agentId: "analyst",
                    callPath: ["analyst"],
                }),
                signal: new AbortController().signal,
                callLock: createCallLock(),
                emit: () => undefined,
            },
        );
        while (!(await itemsOf(run.runThreadId)).some((item) => item.kind === "agent.ask")) await sleep(20);
        await DBOS.retrieveWorkflow(
            await wakeTurn(run, [
                callTools(toolCall("s1", "send_to_agent", { to: "T2S1", message: "The column batch_id holds the batch." })),
                reply([text("Answered.")]),
            ]),
        ).getResult();

        expect(JSON.stringify(unwrapOrThrow(await answered))).toContain("The column batch_id holds the batch.");
        expect(promptTextOf(current.calls[0])).toContain("Which column holds the batch?");
        expect(await decisionKinds(run.runId)).toEqual(["step_ask", "step_ask_answered"]);
    });
});
