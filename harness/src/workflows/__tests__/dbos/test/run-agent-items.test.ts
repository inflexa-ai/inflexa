/**
 * The events of a run as items of the inbox of its run agent, and the report of the run agent in each subscribed thread,
 * against the real engine. The production parent (`runExecuteAnalysisBody`) runs over a stubbed deps bundle, and each
 * child is a stub workflow that settles its step at once with the status that the case names. The run agent is a stub
 * too: the wake of its thread after the end of the steps sends the outcome that the case names.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { RUN_AGENT_OUTCOME_TOPIC, type RunAgentOutcome } from "../../../../agents/run-agent-turn.js";
import { runAgentHandleOf } from "../../../../agents/run-agent.js";
import { withTransaction } from "../../../../lib/db-result.js";
import { insertRunAgent, runAgentThreadIdOf, stepThreadIdOf } from "../../../../state/agent-instances.js";
import { decisionsOf } from "../../../../state/run-decisions.js";
import { defaultKindRegistry, renderItems } from "../../../../inbox/kinds.js";
import { putItem, takeItems } from "../../../../inbox/items.js";
import { unwrapOrThrow } from "../../../../lib/result.js";
import { createPostgresMemory } from "../../../../memory/postgres-memory.js";
import { unusedChatProvider } from "../../../../providers/__fixtures__/chat-provider.js";
import type { AnalysisStep } from "../../../../schemas/workflow-state.js";
import { insertRun, upsertAnalysis } from "../../../../state/index.js";
import { subscribeThread, watchStep, type StepWatchEvent } from "../../../../state/run-subscriptions.js";
import { stepSummaryPaths } from "../../../../workspace/paths.js";
import { runExecuteAnalysisBody, type ExecuteAnalysisDeps, type ExecuteAnalysisResult } from "../../../execute-analysis.js";
import type { SandboxStepInput, SandboxStepResult } from "../../../sandbox-step.js";
import { singleCatalog } from "../../../../catalog/owner.js";
import { testRunSetup, createInMemoryCatalog } from "../../../../catalog/memory.js";
import { EMPTY_PROJECT_VIEW } from "../../../../workspace/project-view.js";
import { readAccessOver } from "../../../../workspace/__fixtures__/read-access.js";
import type { ReadAccess } from "../../../../workspace/read-access.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

type RunCase = {
    readonly analysisId: string;
    readonly outcomes: Readonly<Record<string, "complete" | "blocked">>;
    readonly woken: string[];
    /** The thread of the run agent of the run. */
    readonly runThreadId: string;
    /** What the run agent sends when the steps end. */
    readonly outcome: RunAgentOutcome;
    readonly synthesisEnabled: boolean;
    /** The dependencies of each step. Absent: none. */
    readonly dependsOn: Readonly<Record<string, readonly string[]>>;
    /** The steps that a retry reused, each mapped to the run that ran it. */
    readonly reused: Readonly<Record<string, string>>;
    readonly readAccess: ReadAccess;
    /** The files of each step that the host does not hold. */
    readonly notStored: Readonly<Record<string, SandboxStepResult["filesNotStored"]>>;
    /** The steps that complete with no summary. */
    readonly noSummary: readonly string[];
    /** The seed that each step got at its dispatch. */
    readonly seeds: Map<string, string>;
};

/** A watch of a test: the thread name, the step, and the event. The thread `run-agent` is the run agent of the run. */
type TestWatch = { readonly thread: string; readonly step: string; readonly event?: StepWatchEvent };

const cases = new Map<string, RunCase>();
let rig: DbosTestRig;
let workspaceRoot: string;
const kinds = defaultKindRegistry();

function caseRunId(current: RunCase): string {
    const found = [...cases.entries()].find(([, value]) => value === current);
    if (found === undefined) throw new Error("no run of the case");
    return found[0];
}

function caseOf(runId: string): RunCase {
    const found = cases.get(runId);
    if (found === undefined) throw new Error(`no case for the run ${runId}`);
    return found;
}

const sandboxStep = DBOS.registerWorkflow(
    async (input: SandboxStepInput): Promise<SandboxStepResult> => {
        const current = caseOf(input.runId);
        current.seeds.set(input.stepId, input.prompt);
        const status = current.outcomes[input.stepId] ?? "complete";
        return Promise.resolve(
            status === "complete"
                ? {
                      status,
                      durationMs: 1,
                      finishReason: null,
                      error: null,
                      filesNotStored: current.notStored[input.stepId],
                      summarized: !current.noSummary.includes(input.stepId),
                  }
                : { status, durationMs: 1, finishReason: null, error: "The count matrix has no gene ids." },
        );
    },
    { name: "run-items-sandbox-step" },
);

function parentDeps(current: RunCase): ExecuteAnalysisDeps {
    return {
        catalogs: singleCatalog(createInMemoryCatalog()),
        pool: rig.pool,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: sandboxStep,
        resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        readAccess: current.readAccess,
        memory: createPostgresMemory({ pool: rig.pool }),
        synthesisModel: "test-model",
        runCharge: { open: () => okAsync(undefined), close: () => okAsync(undefined) },
        runAuthorizer: {
            authorize() {
                throw new Error("runAuthorizer.authorize not exercised");
            },
            revoke: () => okAsync(undefined),
            revokeByMandateId: () => okAsync(undefined),
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        },
        runItems: {
            kinds,
            wake: async (threadId) => {
                current.woken.push(threadId);
                // The stub run agent ends the run when the steps ended: its turn sends the outcome.
                if (threadId !== current.runThreadId) return;
                const { rows } = await rig.pool.query("SELECT 1 FROM cortex_inbox_items WHERE thread_id = $1 AND kind = 'run.steps.ended'", [threadId]);
                if (rows.length === 0) return;
                await rig.pool.query("UPDATE cortex_analysis_threads SET run_outcome = $2 WHERE thread_id = $1", [threadId, current.outcome.status]);
                await DBOS.send(caseRunId(current), current.outcome, RUN_AGENT_OUTCOME_TOPIC, `outcome:${caseRunId(current)}`);
            },
        },
    };
}

function planStep(id: string): AnalysisStep {
    return {
        id,
        name: id,
        track: "T1",
        step_type: "analysis",
        question: "noop",
        acceptance_criteria: ["noop"],
        depends_on: [],
        status: "pending",
        agent: "analyst",
        maxSteps: 10,
    };
}

const parent = DBOS.registerWorkflow(
    async (input: { analysisId: string; planId: string }): Promise<ExecuteAnalysisResult> => {
        const runId = DBOS.workflowID;
        if (runId === undefined) throw new Error("the run has no workflow id");
        const current = caseOf(runId);
        const stepIds = Object.keys(current.outcomes);
        return runExecuteAnalysisBody(
            {
                setup: testRunSetup(),
                analysisId: input.analysisId,
                planId: input.planId,
                planSummary: "test plan",
                threadId: "chat-1",
                steps: stepIds.map((id) => ({ id, depends_on: [...(current.dependsOn[id] ?? [])] })),
                planStepById: Object.fromEntries(stepIds.map((id) => [id, { ...planStep(id), depends_on: [...(current.dependsOn[id] ?? [])] }])),
                agentByStepId: Object.fromEntries(stepIds.map((id) => [id, "analyst"])),
                synthesisEnabled: current.synthesisEnabled,
                reusedStepRunById: current.reused,
                runSession: {
                    identity: { user: "u-1", org: "org-1" },
                    scope: { kind: "analysis", analysisId: input.analysisId, projectId: "p1", threadId: "chat-1" },
                    provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                    runFrame: { runId },
                    auth: makeLocalAuth(),
                },
            },
            parentDeps(current),
        );
    },
    { name: "run-items-execute-analysis" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("run_items");
    workspaceRoot = await mkdtemp(join(tmpdir(), "cortex-run-items-"));
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

/** Run one plan to its end, with the threads subscribed before the start. */
async function run(
    prefix: string,
    outcomes: RunCase["outcomes"],
    subscribers: Readonly<Record<string, "wake" | "observe">>,
    agent: { readonly outcome: RunAgentOutcome; readonly synthesisEnabled?: boolean } = { outcome: REPORTED },
    stepWatches: readonly TestWatch[] = [],
    before: {
        readonly dependsOn?: Readonly<Record<string, readonly string[]>>;
        /** The messages that the run agent sent to each step before the run started. */
        readonly messages?: Readonly<Record<string, string>>;
        /** The steps that a retry reused, each mapped to the run that ran it. */
        readonly reused?: Readonly<Record<string, string>>;
        /** The steps that complete with no summary, in a run with a synthesis. */
        readonly noSummary?: readonly string[];
        readonly notStored?: RunCase["notStored"];
        readonly readAccess?: ReadAccess;
        /** The run agent failed before the end of the steps: its outcome mark exists when the steps end. */
        readonly agentFailedEarly?: boolean;
        /**
         * A recovery of the end of the steps: the end item committed with this classification before the checkpoint, and
         * then the synthesis failed, thus the outcome mark exists when the step runs again.
         */
        readonly committedEnd?: { readonly runAgentFailed: boolean };
    } = {},
): Promise<RunCase & { runId: string }> {
    const runId = rig.nextWorkflowId(`${prefix}-`);
    const analysisId = `a-${runId}`;
    const planId = `plan-${runId}`;
    (await upsertAnalysis(rig.pool, analysisId, null))._unsafeUnwrap();
    await rig.pool.query(`INSERT INTO cortex_plans (plan_id, analysis_id, plan, parent_plan_id, created_at) VALUES ($1, $2, $3::jsonb, NULL, $4)`, [
        planId,
        analysisId,
        JSON.stringify({ steps: [] }),
        new Date().toISOString(),
    ]);
    (await insertRun(rig.pool, { runId, analysisId, planId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    unwrapOrThrow(await withTransaction(rig.pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })));
    for (const [name, mode] of Object.entries(subscribers)) {
        const threadId = `${name}-${runId}`;
        await rig.pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, $2, 'u-1')", [threadId, analysisId]);
        unwrapOrThrow(await subscribeThread(rig.pool, { runId, threadId, mode }));
    }
    const runThreadId = runAgentThreadIdOf(runId);
    for (const watch of stepWatches)
        unwrapOrThrow(
            await watchStep(rig.pool, {
                runId,
                stepId: watch.step,
                threadId: watch.thread === "run-agent" ? runThreadId : `${watch.thread}-${runId}`,
                event: watch.event ?? "ended",
            }),
        );
    for (const [stepId, message] of Object.entries(before.messages ?? {})) {
        const threadId = stepThreadIdOf(runThreadId, stepId);
        const payload = { from: runAgentHandleOf(runId), to: stepId, instance: threadId, generation: 0, text: message, callId: `m-${stepId}` };
        unwrapOrThrow(await putItem(rig.pool, kinds.itemOf("agent.message", { threadId, source: `thread:${runThreadId}`, payload })));
    }
    if (before.committedEnd !== undefined) {
        const payload = { runId, completed: Object.keys(outcomes), failed: [], runAgentFailed: before.committedEnd.runAgentFailed };
        unwrapOrThrow(await putItem(rig.pool, kinds.itemOf("run.steps.ended", { threadId: runThreadId, source: `run:${runId}`, payload })));
    }
    if (before.agentFailedEarly === true || before.committedEnd !== undefined)
        await rig.pool.query("UPDATE cortex_analysis_threads SET run_outcome = 'failed' WHERE thread_id = $1", [runThreadId]);
    const current: RunCase = {
        analysisId,
        outcomes,
        woken: [],
        runThreadId,
        outcome: agent.outcome,
        synthesisEnabled: agent.synthesisEnabled ?? false,
        dependsOn: before.dependsOn ?? {},
        reused: before.reused ?? {},
        readAccess: before.readAccess ?? readAccessOver(workspaceRoot),
        notStored: before.notStored ?? {},
        noSummary: before.noSummary ?? [],
        seeds: new Map(),
    };
    cases.set(runId, current);
    // A run with a synthesis needs the summary of a step on disk.
    if (current.synthesisEnabled)
        for (const stepId of Object.keys(outcomes).filter((id) => before.noSummary?.includes(id) !== true)) {
            const [path] = stepSummaryPaths(current.reused[stepId] ?? runId, stepId);
            await mkdir(join(workspaceRoot, path, ".."), { recursive: true });
            await writeFile(join(workspaceRoot, path), `# ${stepId}\nThe step found 412 genes.\n`);
        }
    // A run whose run agent failed ends its workflow with an error, after its terminal block.
    await (await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId })).getResult().catch((error: unknown) => {
        if (agent.outcome.status !== "failed") throw error;
    });
    return { ...current, runId };
}

type ItemRow = { kind: string; wake: boolean; count: number; payload: Record<string, unknown> };

async function itemsOf(threadId: string): Promise<ItemRow[]> {
    const { rows } = await rig.pool.query<ItemRow>("SELECT kind, wake, count, payload FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY seq", [threadId]);
    return rows;
}

/** The report of an ad hoc run: the result of its step. */
const REPORTED: RunAgentOutcome = {
    status: "reported",
    reason: "The step found 412 genes at FDR 0.05. Its summary is at runs/x/s1/summary.md.",
    findings: [],
    text: "The step found 412 genes at FDR 0.05.",
};

describe("the items of the run agent of a retry", () => {
    it("names each reused step with the path of its summary in the end of the steps, and dispatches only the other steps", async () => {
        // The ledger row of a reused step references its source run.
        (await upsertAnalysis(rig.pool, "a-run-source", null))._unsafeUnwrap();
        (await insertRun(rig.pool, { runId: "run-source", analysisId: "a-run-source", planId: null, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const done = await run("retry", { s1: "complete", s2: "complete" }, {}, { outcome: REPORTED, synthesisEnabled: true }, [], {
            dependsOn: { s2: ["s1"] },
            reused: { s1: "run-source" },
        });

        const agentItems = await itemsOf(done.runThreadId);
        expect(agentItems.filter((item) => item.kind === "step.started").map((item) => item.payload.stepId)).toEqual(["s2"]);
        const ended = agentItems.find((item) => item.kind === "run.steps.ended");
        expect(ended?.payload).toMatchObject({ completed: ["s1", "s2"], reused: [`s1 at ${stepSummaryPaths("run-source", "s1")[0]}`] });

        const taken = unwrapOrThrow(await takeItems(rig.pool, done.runThreadId, { turnId: "turn-1", step: "opening" }));
        const rendered = renderItems(kinds, taken).map((item) => item.text);
        expect(rendered.at(-1)).toContain(
            `Completed in an earlier run and reused, thus no step item came for them. Their summaries: s1 at runs/run-source/s1/`,
        );
    });
});

/** A read access that fails each second read, from the first one, as over a network that is down for a moment. */
function readsOnTheSecondTry(access: ReadAccess): ReadAccess {
    let down = false;
    const firstBytes: ReadAccess["firstBytes"] = (session, files, ...rest) => {
        down = !down;
        if (!down) return access.firstBytes(session, files, ...rest);
        const error = { type: "fetch_failed", op: "storage.read", cause: new Error("the storage is down") } as const;
        return Promise.resolve(files.map(() => ({ kind: "failed", error }) as const));
    };
    return { ...access, firstBytes };
}

describe("the summaries of the completed steps", () => {
    it("names each completed step with no summary in the end of the steps", async () => {
        const done = await run("no-summary", { s1: "complete", s2: "complete" }, {}, { outcome: REPORTED, synthesisEnabled: true }, [], { noSummary: ["s2"] });

        const taken = unwrapOrThrow(await takeItems(rig.pool, done.runThreadId, { turnId: "turn-1", step: "opening" }));
        const ended = renderItems(kinds, taken).at(-1)?.text;
        const completed = ended?.split("\n").find((line) => line.startsWith("Completed: "));
        expect(["Completed: s1, s2.", "Completed: s2, s1."]).toContain(completed ?? "no such line");
        expect(ended).toContain("Completed with no summary, thus read their files for their results: s2.");
    });

    it("reads them again after a failed read, for the seed of a step and for the end of the steps", async () => {
        const done = await run("flaky-host", { s1: "complete", s2: "complete" }, {}, { outcome: REPORTED, synthesisEnabled: true }, [], {
            dependsOn: { s2: ["s1"] },
            readAccess: readsOnTheSecondTry(readAccessOver(workspaceRoot)),
        });

        expect(done.seeds.get("s2")).toContain("The step found 412 genes.");
        const ended = (await itemsOf(done.runThreadId)).find((item) => item.kind === "run.steps.ended");
        expect(ended?.payload).toMatchObject({ completed: ["s1", "s2"], summaries: true, noSummary: [] });
    }, 20_000);
});

describe("the items of the run agent", () => {
    it("puts each submitted summary into one coalesced item that wakes nothing, wakes the run agent at the end of the steps, and reports to the launching thread", async () => {
        const done = await run("all-done", { s1: "complete", s2: "complete", s3: "complete" }, { chat: "wake" });
        const chat = `chat-${done.runId}`;

        const agentItems = await itemsOf(done.runThreadId);
        expect(agentItems.map((item) => [item.kind, item.wake, item.count])).toEqual([
            ["step.started", false, 1],
            ["step.started", false, 1],
            ["step.started", false, 1],
            ["step.submitted", false, 3],
            ["run.steps.ended", true, 1],
        ]);
        expect(agentItems[0]?.payload).toEqual({ runId: done.runId, stepId: "s1", delivered: 0 });
        expect(agentItems[4]?.payload).toMatchObject({ runId: done.runId, synthesis: false, summaries: false, failed: [], undelivered: [] });
        // No step event reaches the chat: the report of the run agent is its one item.
        const chatItems = await itemsOf(chat);
        expect(chatItems.map((item) => [item.kind, item.wake])).toEqual([["agent.report", true]]);
        expect(chatItems[0]?.payload).toMatchObject({ from: runAgentHandleOf(done.runId), runId: done.runId });
        expect(chatItems[0]?.payload.text).toEqual(expect.stringContaining("412 genes"));
        // The starts and the submits wake nothing: the run agent wakes once, at the end of the steps, and the chat wakes once for the report.
        expect(done.woken).toEqual([done.runThreadId, chat]);

        const taken = unwrapOrThrow(await takeItems(rig.pool, done.runThreadId, { turnId: "turn-1", step: "opening" }));
        const rendered = renderItems(kinds, taken).map((item) => item.text);
        expect(rendered[0]).toContain(`[run ${done.runId} step s1 started] The step started.`);
        expect(rendered[3]).toContain(`[run ${done.runId}] A step submitted its summary.`);
        expect(rendered[3]).toContain("(This notification occurred 3 times.)");
        expect(rendered[4]).toContain("This run has no synthesis. End the run with report");
    });

    it("gives the files that are not stored in an item of their own, which wakes nothing and which no later submit replaces", async () => {
        const missing = { path: "runs/r/s1/work/a.csv", error: "The storage refused the name of the file." };
        const done = await run("not-stored", { s1: "complete", s2: "complete", s3: "complete" }, { chat: "wake" }, undefined, [], {
            notStored: { s1: [missing] },
        });

        const submitted = (await itemsOf(done.runThreadId)).filter((item) => item.kind === "step.submitted");
        expect(submitted.map((item) => item.wake)).toEqual([false, false]);
        expect(submitted.find((item) => Array.isArray(item.payload.filesNotStored))?.count).toBe(1);
        expect(submitted.find((item) => item.payload.filesNotStored === null)?.count).toBe(2);
        const taken = unwrapOrThrow(await takeItems(rig.pool, done.runThreadId, { turnId: "turn-1", step: "opening" }));
        const texts = renderItems(kinds, taken).map((item) => item.text);
        expect(texts.filter((text) => text.includes(`- ${missing.path}: ${missing.error}`))).toHaveLength(1);
    });

    it("gives the files that are not stored of a step with no summary, and no item for a step with neither", async () => {
        const missing = { path: "runs/r/s1/work/a.csv", error: "The storage refused the name of the file." };
        const done = await run("not-stored-no-summary", { s1: "complete", s2: "complete" }, { chat: "wake" }, undefined, [], {
            notStored: { s1: [missing] },
            noSummary: ["s1", "s2"],
        });

        const submitted = (await itemsOf(done.runThreadId)).filter((item) => item.kind === "step.submitted");
        expect(submitted.map((item) => item.payload)).toEqual([{ runId: done.runId, stepId: "s1", summaryPath: null, filesNotStored: [missing] }]);
        const taken = unwrapOrThrow(await takeItems(rig.pool, done.runThreadId, { turnId: "turn-1", step: "opening" }));
        expect(renderItems(kinds, taken).some((item) => item.text.includes("The step s1 completed, with no summary."))).toBe(true);
    });

    it("wakes the run agent for a reported blocker, and gives an observer the report with no wake", async () => {
        const partial = await run("blocked", { s1: "complete", s2: "blocked" }, { chat: "wake", watcher: "observe" });
        const watcher = `watcher-${partial.runId}`;

        const agentItems = await itemsOf(partial.runThreadId);
        expect(agentItems.find((item) => item.kind === "step.reported")).toMatchObject({
            wake: true,
            payload: { runId: partial.runId, stepId: "s2", reason: "The count matrix has no gene ids." },
        });
        expect((await itemsOf(watcher)).map((item) => [item.kind, item.wake])).toEqual([["agent.report", false]]);
        expect(partial.woken).not.toContain(watcher);
    });

    it("puts the end of a watched step into the watching thread, and wakes it", async () => {
        const watched = await run("step-watch", { s1: "complete", s2: "blocked" }, { chat: "wake" }, { outcome: REPORTED }, [
            { thread: "watcher", step: "s2" },
        ]);
        const watcher = `watcher-${watched.runId}`;

        const items = await itemsOf(watcher);
        expect(items.map((item) => [item.kind, item.wake])).toEqual([["step.ended", true]]);
        expect(items[0]?.payload).toMatchObject({ runId: watched.runId, stepId: "s2", status: "blocked", error: "The count matrix has no gene ids." });
        expect(watched.woken).toContain(watcher);
        // A subscription of the run gives no step event.
        expect((await itemsOf(`chat-${watched.runId}`)).map((item) => item.kind)).toEqual(["agent.report"]);
    });

    it("puts the start of a watched step into the watching thread, and wakes it", async () => {
        const watched = await run("start-watch", { s1: "complete" }, { chat: "wake" }, { outcome: REPORTED }, [
            { thread: "watcher", step: "s1", event: "started" },
        ]);
        const watcher = `watcher-${watched.runId}`;

        expect((await itemsOf(watcher)).map((item) => [item.kind, item.wake, item.payload])).toEqual([
            ["step.started", true, { runId: watched.runId, stepId: "s1" }],
        ]);
        expect(watched.woken).toContain(watcher);
    });

    it("wakes the run agent at the start of a step that it watches, with one item of the start", async () => {
        const watched = await run("agent-start-watch", { s1: "complete", s2: "complete" }, { chat: "wake" }, { outcome: REPORTED }, [
            { thread: "run-agent", step: "s2", event: "started" },
        ]);

        const starts = (await itemsOf(watched.runThreadId)).filter((item) => item.kind === "step.started");
        expect(starts.map((item) => [item.payload.stepId, item.wake])).toEqual([
            ["s1", false],
            ["s2", true],
        ]);
        // The start of s2 and the end of the steps each wake the run agent.
        expect(watched.woken.filter((threadId) => threadId === watched.runThreadId)).toHaveLength(2);
    });

    it("counts the messages that waited for the start of a step, and drops and reports the messages of a step that never started", async () => {
        const steered = await run("queued", { s1: "blocked", s2: "complete" }, { chat: "wake" }, { outcome: REPORTED }, [], {
            dependsOn: { s2: ["s1"] },
            messages: { s1: "Also write qc_rule_choice.txt.", s2: "Also write run_canary.txt." },
        });

        const agentItems = await itemsOf(steered.runThreadId);
        expect(agentItems.find((item) => item.kind === "step.started")?.payload).toEqual({ runId: steered.runId, stepId: "s1", delivered: 1 });
        expect(agentItems.filter((item) => item.kind === "step.started")).toHaveLength(1);
        expect(agentItems.find((item) => item.kind === "run.steps.ended")?.payload).toMatchObject({ failed: ["s1", "s2"], undelivered: ["s2"] });
        // The message of the step that started stays in its inbox for its turn. The message of s2 is gone with its id.
        const s2Thread = stepThreadIdOf(steered.runThreadId, "s2");
        expect(await itemsOf(stepThreadIdOf(steered.runThreadId, "s1"))).toHaveLength(1);
        expect(await itemsOf(s2Thread)).toEqual([]);
        const ids = await rig.pool.query("SELECT 1 FROM cortex_inbox_item_ids WHERE thread_id = $1", [s2Thread]);
        expect(ids.rows).toEqual([]);

        const taken = unwrapOrThrow(await takeItems(rig.pool, steered.runThreadId, { turnId: "turn-1", step: "opening" }));
        const rendered = renderItems(kinds, taken).map((item) => item.text);
        expect(rendered.find((line) => line.includes("step s1 started"))).toContain("It got the message that waited for its start.");
        expect(rendered.at(-1)).toContain("Your messages to steps that did not start reached no step: s2.");
    });

    it("fails the run when the run agent failed before the end of the steps, and puts run.failed that names the run agent", async () => {
        const failed = await run(
            "agent-failed",
            { s1: "complete" },
            { chat: "wake" },
            {
                outcome: { status: "failed", reason: "The model provider refused each request.", findings: [], text: "" },
            },
            [],
            { agentFailedEarly: true },
        );

        const { rows } = await rig.pool.query<{ status: string }>("SELECT status FROM cortex_runs WHERE run_id = $1", [failed.runId]);
        expect(rows[0]?.status).toBe("failed");
        const chatItems = await itemsOf(`chat-${failed.runId}`);
        expect(chatItems.map((item) => item.kind)).toEqual(["run.failed"]);
        expect(chatItems[0]?.payload).toMatchObject({ agent: runAgentHandleOf(failed.runId) });
        expect(unwrapOrThrow(await decisionsOf(rig.pool, failed.runId))).toEqual([]);
    });

    it("keeps the run completed when only the synthesis failed, records the failure, and reports it to the launching thread", async () => {
        const reason = "The model provider refused each request.";
        const done = await run(
            "synthesis-failed",
            { s1: "complete" },
            { chat: "wake" },
            { synthesisEnabled: true, outcome: { status: "failed", reason, findings: [], text: `The run agent failed: ${reason}` } },
        );

        const { rows } = await rig.pool.query<{ status: string; error: string | null; synthesis_status: string; synthesis_reason: string }>(
            "SELECT status, error, synthesis_status, synthesis_reason FROM cortex_runs WHERE run_id = $1",
            [done.runId],
        );
        expect(rows[0]).toEqual({ status: "completed", error: null, synthesis_status: "failed", synthesis_reason: reason });
        const synthesisRow = await rig.pool.query<{ status: string; error: string }>(
            "SELECT status, error FROM cortex_step_executions WHERE run_id = $1 AND step_id = 'synthesis'",
            [done.runId],
        );
        expect(synthesisRow.rows[0]).toEqual({ status: "failed", error: reason });
        const chatItems = await itemsOf(`chat-${done.runId}`);
        expect(chatItems.map((item) => item.kind)).toEqual(["agent.report"]);
        expect(chatItems[0]?.payload.text).toEqual(expect.stringContaining(reason));
        expect((await DBOS.getWorkflowStatus(done.runId))?.status).toBe("SUCCESS");
    });

    it("keeps the classification of the committed end item when the end of the steps runs again after a synthesis failure", async () => {
        const reason = "The model provider refused each request.";
        const recovered = await run(
            "recovered-end",
            { s1: "complete" },
            { chat: "wake" },
            { synthesisEnabled: true, outcome: { status: "failed", reason, findings: [], text: `The run agent failed: ${reason}` } },
            [],
            { committedEnd: { runAgentFailed: false } },
        );

        const { rows } = await rig.pool.query<{ status: string; synthesis_status: string }>(
            "SELECT status, synthesis_status FROM cortex_runs WHERE run_id = $1",
            [recovered.runId],
        );
        expect(rows[0]).toEqual({ status: "completed", synthesis_status: "failed" });
        expect((await itemsOf(`chat-${recovered.runId}`)).map((item) => item.kind)).toEqual(["agent.report"]);
    });

    it("puts a report whose failure text holds a NUL character without it", async () => {
        const reason = "The model provider refused\u0000 each request.";
        const done = await run(
            "nul-report",
            { s1: "complete" },
            { chat: "wake" },
            { synthesisEnabled: true, outcome: { status: "failed", reason, findings: [], text: `The run agent failed: ${reason}` } },
        );

        const chatItems = await itemsOf(`chat-${done.runId}`);
        expect(chatItems.map((item) => item.kind)).toEqual(["agent.report"]);
        expect(chatItems[0]?.payload.text).toEqual(expect.stringContaining("The model provider refused each request."));
        const { rows } = await rig.pool.query<{ status: string }>("SELECT status FROM cortex_runs WHERE run_id = $1", [done.runId]);
        expect(rows[0]?.status).toBe("completed");
    });

    it("records the synthesis of the run agent on the synthesis row and on the run row", async () => {
        const produced = await run(
            "produced",
            { s1: "complete" },
            { chat: "wake" },
            {
                synthesisEnabled: true,
                outcome: {
                    status: "produced",
                    findings: [{ title: "Interferon response", confidence: "high" }],
                    text: "The synthesis is ready.",
                    synthesisPath: "runs/x/synthesis.json",
                },
            },
        );

        const { rows } = await rig.pool.query<{ status: string; synthesis_status: string }>(
            "SELECT status, synthesis_status FROM cortex_runs WHERE run_id = $1",
            [produced.runId],
        );
        expect(rows[0]).toMatchObject({ status: "completed", synthesis_status: "produced" });
        const synthesisRow = await rig.pool.query<{ status: string; agent_id: string }>(
            "SELECT status, agent_id FROM cortex_step_executions WHERE run_id = $1 AND step_id = 'synthesis'",
            [produced.runId],
        );
        expect(synthesisRow.rows[0]).toMatchObject({ status: "completed", agent_id: "runner" });
    });
});
