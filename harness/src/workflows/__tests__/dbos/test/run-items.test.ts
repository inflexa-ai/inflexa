/**
 * The events of a run as items of the inbox of each subscribed thread, against the real engine. The production parent
 * (`runExecuteAnalysisBody`) runs over a stubbed deps bundle, and each child is a stub workflow that settles its step
 * at once with the status that the case names.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { makeFakeWorkspaceFs } from "../../../../agents/sandbox/__fixtures__/deps.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { setupOf } from "../../../../catalog/memory.js";
import { defaultKindRegistry, renderItems } from "../../../../inbox/kinds.js";
import { takeItems } from "../../../../inbox/items.js";
import { unwrapOrThrow } from "../../../../lib/result.js";
import { createWorkingMemory } from "../../../../memory/working-memory.js";
import { unusedChatProvider } from "../../../../providers/__fixtures__/chat-provider.js";
import type { AnalysisStep } from "../../../../schemas/workflow-state.js";
import { insertRun, upsertAnalysis } from "../../../../state/index.js";
import { subscribeThread } from "../../../../state/run-subscriptions.js";
import { runExecuteAnalysisBody, type ExecuteAnalysisDeps, type ExecuteAnalysisResult } from "../../../execute-analysis.js";
import type { SandboxStepInput, SandboxStepResult } from "../../../sandbox-step.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

type RunCase = { readonly analysisId: string; readonly outcomes: Readonly<Record<string, "complete" | "blocked">>; readonly woken: string[] };

const cases = new Map<string, RunCase>();
let rig: DbosTestRig;
let workspaceRoot: string;
const kinds = defaultKindRegistry();

function caseOf(runId: string): RunCase {
    const found = cases.get(runId);
    if (found === undefined) throw new Error(`no case for the run ${runId}`);
    return found;
}

const sandboxStep = DBOS.registerWorkflow(
    async (input: SandboxStepInput): Promise<SandboxStepResult> => {
        const status = caseOf(input.runId).outcomes[input.stepId] ?? "complete";
        return Promise.resolve(
            status === "complete"
                ? { status, durationMs: 1, finishReason: null, error: null }
                : { status, durationMs: 1, finishReason: null, error: "The count matrix has no gene ids." },
        );
    },
    { name: "run-items-sandbox-step" },
);

function parentDeps(current: RunCase): ExecuteAnalysisDeps {
    return {
        pool: rig.pool,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: sandboxStep,
        resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
        workspaceFs: makeFakeWorkspaceFs(),
        workingMemory: createWorkingMemory(rig.pool),
        synthesisModel: "test-model",
        synthesisSetup: () => Promise.resolve(setupOf("synthesizer")),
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
            wake: (threadId) => {
                current.woken.push(threadId);
                return Promise.resolve();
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
                analysisId: input.analysisId,
                planId: input.planId,
                planSummary: "test plan",
                threadId: "chat-1",
                steps: stepIds.map((id) => ({ id, depends_on: [] })),
                planStepById: Object.fromEntries(stepIds.map((id) => [id, planStep(id)])),
                agentByStepId: Object.fromEntries(stepIds.map((id) => [id, "analyst"])),
                synthesisEnabled: false,
                runSession: {
                    identity: { user: "u-1" },
                    scope: { kind: "analysis", analysisId: input.analysisId, threadId: "chat-1" },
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
    for (const [threadId, mode] of Object.entries(subscribers))
        unwrapOrThrow(await subscribeThread(rig.pool, { runId, threadId: `${threadId}-${runId}`, mode }));
    const current: RunCase = { analysisId, outcomes, woken: [] };
    cases.set(runId, current);
    await (await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId })).getResult();
    return { ...current, runId };
}

type ItemRow = { kind: string; wake: boolean; count: number; payload: Record<string, unknown> };

async function itemsOf(threadId: string): Promise<ItemRow[]> {
    const { rows } = await rig.pool.query<ItemRow>("SELECT kind, wake, count, payload FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY seq", [threadId]);
    return rows;
}

describe("the items of a run", () => {
    it("put one coalesced step item and one run.done into the launching thread, and wake it once", async () => {
        const done = await run("all-done", { s1: "complete", s2: "complete", s3: "complete" }, { chat: "wake" });
        const thread = `chat-${done.runId}`;

        const items = await itemsOf(thread);
        expect(items.map((item) => [item.kind, item.wake, item.count])).toEqual([
            ["run.step.done", false, 3],
            ["run.done", true, 1],
        ]);
        expect(items[0]?.payload).toMatchObject({
            runId: done.runId,
            completed: 3,
            total: 3,
            summaryPath: `runs/${done.runId}/${JSON.stringify(items[0]?.payload.stepId).replaceAll('"', "")}/summary.md`,
        });
        expect(items[1]?.payload).toMatchObject({ runId: done.runId, status: "completed", synthesisPath: null });
        // Only run.done wakes the free thread.
        expect(done.woken).toEqual([thread]);

        const taken = unwrapOrThrow(await takeItems(rig.pool, thread, { turnId: "turn-1", step: "opening" }));
        const rendered = renderItems(kinds, taken).map((item) => item.text);
        expect(rendered[0]).toContain(`[run ${done.runId} progress] 3 of 3 steps completed.`);
        expect(rendered[0]).toContain("(This notification occurred 3 times.)");
        expect(rendered[1]).toContain(`[run ${done.runId} done] The run is completed. It has no synthesis.`);
    });

    it("put a blocked step with its reason, wake the thread for it, and give an observer the items with no wake", async () => {
        const partial = await run("blocked", { s1: "complete", s2: "blocked" }, { chat: "wake", watcher: "observe" });
        const chat = `chat-${partial.runId}`;
        const watcher = `watcher-${partial.runId}`;

        const items = await itemsOf(chat);
        expect(items.map((item) => item.kind).sort()).toEqual(["run.done", "run.step.blocked", "run.step.done"]);
        expect(items.find((item) => item.kind === "run.step.blocked")).toMatchObject({
            wake: true,
            payload: { runId: partial.runId, stepId: "s2", reason: "The count matrix has no gene ids." },
        });
        expect(items.find((item) => item.kind === "run.done")?.payload).toMatchObject({ status: "partial" });
        expect((await itemsOf(watcher)).map((item) => item.wake)).toEqual([false, false, false]);
        expect(partial.woken.filter((threadId) => threadId === chat)).toHaveLength(2);
        expect(partial.woken).not.toContain(watcher);
    });
});
