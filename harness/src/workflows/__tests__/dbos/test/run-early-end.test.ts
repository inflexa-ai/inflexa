/**
 * A run whose workflow ends before its terminal block (workflow-failure-lifecycle and run-launch specs), against the real
 * engine and the real launch. The row of a run and the end of its workflow agree, thus the plan is free again.
 */

import { afterAll, beforeAll, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";

import { setupDbosForTests, waitForTerminal, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import type { AgentSession } from "../../../../auth/types.js";
import type { RunCharge } from "../../../../billing/run-charge.js";
import { createInMemoryCatalog, TEST_RUN_MODELS, testCatalogServices } from "../../../../catalog/memory.js";
import { singleCatalog } from "../../../../catalog/owner.js";
import { createDbosRunLauncher } from "../../../../execution/dbos-run-launcher.js";
import { createRunCanceler, DEAD_RUN_REASON } from "../../../../execution/run-canceler.js";
import type { RunAuthorizer } from "../../../../execution/run-authorizer.js";
import { defaultKindRegistry } from "../../../../inbox/kinds.js";
import { createPostgresMemory } from "../../../../memory/postgres-memory.js";
import { createThreadStore } from "../../../../memory/thread-store.js";
import { unusedChatProvider } from "../../../../providers/__fixtures__/chat-provider.js";
import { runAgentThreadIdOf } from "../../../../state/agent-instances.js";
import { recordPause } from "../../../../state/paused-work.js";
import { insertStepExecution, queryRun, queryStepsByRun, upsertAnalysis, upsertPlan, type CortexRunRow } from "../../../../state/index.js";
import { insertPendingAsk } from "../../../../tools/approval/queries.js";
import { launchPlanRun, type LaunchPlanRunDeps } from "../../../../tools/execute-analysis.js";
import { EMPTY_PROJECT_VIEW } from "../../../../workspace/project-view.js";
import {
    RUN_BODY_FAILED,
    runExecuteAnalysisBody,
    type ExecuteAnalysisDeps,
    type ExecuteAnalysisInput,
    type ExecuteAnalysisResult,
    type RunObservation,
} from "../../../execute-analysis.js";
import type { SandboxStepInput, SandboxStepResult } from "../../../sandbox-step.js";
import { readAccessOver } from "../../../../workspace/__fixtures__/read-access.js";

// An engine that an earlier test file launched refuses a registration. A plain shutdown keeps the workflows that are
// registered, and `beforeAll` launches the engine again.
if (DBOS.isInitialized()) await DBOS.shutdown();

const ANALYSIS_ID = "analysis-early-end";
const TIMEOUT_MS = 30_000;

let rig: DbosTestRig;
let workspaceRoot: string;
/** `step-a` waits for it, thus a test can change the rows of its run before the body fails. */
const stepAMayStart = Promise.withResolvers<undefined>();
/** The charge closes and the revokes of each run, in order. */
const ends = new Map<string, string[]>();

function ended(runId: string, act: string): void {
    ends.set(runId, [...(ends.get(runId) ?? []), act]);
}

const runCharge: RunCharge = {
    open: () => okAsync(undefined),
    close: ({ runId, outcome, session: { identity } }) => {
        ended(runId, `close:${outcome.kind}:${identity.user}`);
        return okAsync(undefined);
    },
};

const runAuthorizer: RunAuthorizer = {
    authorize: ({ scope, frame }) =>
        okAsync({
            runSession: {
                identity: { user: "owner", org: "org-1" },
                scope,
                provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                runFrame: frame,
                auth: makeLocalAuth(),
            },
            mandateId: `mandate:${frame.runId}`,
        }),
    revoke: ({ runFrame }, reason) => {
        ended(runFrame.runId, `revoke:${reason}`);
        return okAsync(undefined);
    },
    revokeByMandateId: ({ mandateId }, reason) => {
        ended(mandateId.slice("mandate:".length), `revoke under the caller:${reason}`);
        return okAsync(undefined);
    },
    suspend: () => okAsync(undefined),
    renew: () => okAsync(undefined),
};

const DONE: SandboxStepResult = { status: "complete", durationMs: 1, finishReason: "stop", error: null, summarized: false };

/** `step-a` runs until a cancel, and `step-c` completes when `step-a` runs. */
const besideStep = DBOS.registerWorkflow(
    async (input: SandboxStepInput): Promise<SandboxStepResult> => {
        if (input.stepId === "step-c") {
            await DBOS.runStep(
                async () => {
                    while ((await stepStatuses(input.runId))["step-a"] !== "running") await sleep(20);
                },
                { name: "wait-for-step-a" },
            );
            return DONE;
        }
        await DBOS.runStep(
            async () => {
                await stepAMayStart.promise;
                (
                    await insertStepExecution(rig.pool, {
                        runId: input.runId,
                        stepId: input.stepId,
                        analysisId: input.analysisId,
                        wave: 0,
                        agentId: "analyst",
                        childWorkflowId: DBOS.workflowID ?? null,
                    })
                )._unsafeUnwrap();
            },
            { name: "mark-running" },
        );
        await DBOS.recv("never", 600);
        throw new Error("the step was not canceled");
    },
    { name: "run-early-end-beside" },
);

function bodyDeps(over: Partial<ExecuteAnalysisDeps> = {}): ExecuteAnalysisDeps {
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(workspaceRoot);
    return {
        catalogs: singleCatalog(createInMemoryCatalog()),
        pool: rig.pool,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: besideStep,
        resolveWorkspaceRoot,
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        readAccess: readAccessOver(workspaceRoot),
        memory: createPostgresMemory({ pool: rig.pool }),
        synthesisModel: "test-model",
        runCharge,
        runAuthorizer,
        ...over,
    };
}

const withoutWorkspace = DBOS.registerWorkflow(
    (input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> =>
        runExecuteAnalysisBody(input, bodyDeps({ resolveWorkspaceRoot: () => Promise.reject(new Error("the workspace root does not resolve")) })),
    { name: "run-early-end-no-workspace" },
);

const doneStep = DBOS.registerWorkflow((_input: SandboxStepInput): Promise<SandboxStepResult> => Promise.resolve(DONE), {
    name: "run-early-end-done-step",
});

/** `step-b` starts after `first`, and the plan data misses it, thus its dispatch throws. */
function failsAtStepB(input: ExecuteAnalysisInput, first: string): ExecuteAnalysisInput {
    return {
        ...input,
        steps: input.steps.map((step) => (step.id === "step-b" ? { ...step, depends_on: [first] } : step)),
        planStepById: Object.fromEntries(Object.entries(input.planStepById).filter(([stepId]) => stepId !== "step-b")),
    };
}

/** Each observation of the runs of `failsBesideStep`. */
const observations: RunObservation[] = [];

/** The body throws after `step-c` completed, while `step-a` runs. */
const failsBesideStep = DBOS.registerWorkflow(
    (input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> =>
        runExecuteAnalysisBody(failsAtStepB(input, "step-c"), bodyDeps({ observeRun: (observation) => observations.push(observation) })),
    { name: "run-early-end-beside-step" },
);

/** The body throws after `step-a` completed, while no step runs. */
const failsAfterStep = DBOS.registerWorkflow(
    (input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> =>
        runExecuteAnalysisBody(
            failsAtStepB(input, "step-a"),
            bodyDeps({ sandboxStepCallable: doneStep, runItems: { kinds: defaultKindRegistry(), wake: () => Promise.resolve() } }),
        ),
    { name: "run-early-end-after-step" },
);

/** DBOS counts the first dispatch as one attempt, thus this limit ends the workflow before its body runs. */
const givenUp = DBOS.registerWorkflow((_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> => Promise.reject(new Error("the body ran")), {
    name: "run-early-end-given-up",
    maxRecoveryAttempts: -1,
});

const agentTurn = DBOS.registerWorkflow(
    async (): Promise<void> => {
        await DBOS.recv("never", 600);
    },
    { name: "run-early-end-agent-turn" },
);

const waits = DBOS.registerWorkflow(
    async (_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> => {
        await DBOS.recv("never", 600);
        throw new Error("the run was not canceled");
    },
    { name: "run-early-end-waits" },
);

let plans = 0;
async function newPlan(stepIds: readonly string[] = ["step-a", "step-b"]): Promise<string> {
    const planId = `pln-${(plans++).toString(16).padStart(8, "0")}`;
    const step = (id: string) => ({
        id,
        name: id,
        track: "T1",
        step_type: "analysis",
        question: "do it",
        acceptance_criteria: ["completes"],
        depends_on: [],
        agent: "analyst",
        maxSteps: 10,
    });
    const plan = { title: "Plan", analytical_narrative: "n", created_at: "2026-01-01T00:00:00Z", steps: stepIds.map(step) };
    (await upsertPlan(rig.pool, { planId, analysisId: ANALYSIS_ID, plan }))._unsafeUnwrap();
    return planId;
}

async function launch(
    planId: string,
    executeAnalysisWorkflow: LaunchPlanRunDeps["executeAnalysisWorkflow"],
    opts: { readonly threadId?: string; readonly runId?: string; readonly user?: string } = {},
): Promise<{ runId: string; started: boolean }> {
    const deps: LaunchPlanRunDeps = {
        pool: rig.pool,
        services: testCatalogServices(createInMemoryCatalog()),
        runModels: TEST_RUN_MODELS,
        executeAnalysisWorkflow,
        runAuthorizer,
        runLauncher: createDbosRunLauncher({ pool: rig.pool }),
        endDeadRun: createRunCanceler({ pool: rig.pool, runCharge, runAuthorizer }).endDeadRun,
    };
    const caller: AgentSession = {
        identity: { user: opts.user ?? "owner", org: "org-1" },
        scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1", threadId: opts.threadId },
        provenance: { agentId: "conversation-agent", callPath: [] },
        auth: makeLocalAuth(),
    };
    return (await launchPlanRun(deps, { session: caller, planId, runId: opts.runId }))._unsafeUnwrap();
}

async function rowOf(runId: string): Promise<CortexRunRow | null> {
    return (await queryRun(rig.pool, runId))._unsafeUnwrap();
}

async function stepStatuses(runId: string): Promise<Record<string, string>> {
    const steps = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap();
    return Object.fromEntries(steps.map((step) => [step.stepId, step.status]));
}

/** The end of the workflow in the engine. `waitForTerminal` does not know the status of a workflow that DBOS gave up. */
async function endOf(runId: string): Promise<string | undefined> {
    const deadline = Date.now() + 10_000;
    for (;;) {
        const status = (await DBOS.getWorkflowStatus(runId))?.status;
        if ((status !== "ENQUEUED" && status !== "PENDING") || Date.now() > deadline) return status;
        await sleep(25);
    }
}

beforeAll(async () => {
    rig = await setupDbosForTests("run_early_end");
    workspaceRoot = await mkdtemp(join(tmpdir(), "run-early-end-"));
    if (!DBOS.isInitialized()) await DBOS.launch();
    (await upsertAnalysis(rig.pool, ANALYSIS_ID))._unsafeUnwrap();
});

afterAll(async () => {
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

it(
    "fails a run whose workspace root does not resolve, and the plan starts again",
    async () => {
        const planId = await newPlan();
        const { runId } = await launch(planId, withoutWorkspace);
        expect(await endOf(runId)).toBe("ERROR");

        expect(await rowOf(runId)).toMatchObject({ status: "failed", error: RUN_BODY_FAILED });
        expect(ends.get(runId)).toEqual(["close:error:owner", "revoke:workflow-failed"]);
        expect(await launch(planId, withoutWorkspace)).toMatchObject({ started: true });
    },
    TIMEOUT_MS,
);

it(
    "stops all work of the run when its body fails",
    async () => {
        const runId = randomUUID();
        const turnId = `turn-${runId}`;
        const now = new Date().toISOString();
        const ask = {
            id: `ask-${runId}`,
            analysisId: ANALYSIS_ID,
            orgId: "org-1",
            userId: "owner",
            threadId: null,
            runId,
            stepId: "step-a",
            title: "t",
            command: "c",
        };
        (
            await insertPendingAsk(rig.pool, { ...ask, detail: null, grantKey: null, grantScope: null, workflowId: `${runId}-0`, createdAt: now })
        )._unsafeUnwrap();
        const pause = { workflowId: `${runId}-0`, workId: runId, analysisId: ANALYSIS_ID, userId: "owner", attempt: 0, topic: "resume", pausedAt: now };
        (await recordPause(rig.pool, { ...pause, workKind: "run", state: "paused", cause: { kind: "host", reason: "no_funds" } }))._unsafeUnwrap();
        await DBOS.startWorkflow(agentTurn, { workflowID: turnId })();

        await launch(await newPlan(["step-a", "step-b", "step-c"]), failsBesideStep, { runId });
        const agentThread = runAgentThreadIdOf(runId);
        await rig.pool.query("UPDATE cortex_analysis_threads SET active_turn_id = $2 WHERE thread_id = $1", [agentThread, turnId]);
        stepAMayStart.resolve(undefined);
        expect(await endOf(runId)).toBe("ERROR");

        expect(await rowOf(runId)).toMatchObject({ status: "partial", error: RUN_BODY_FAILED });
        expect((await waitForTerminal(`${runId}-0`))?.status).toBe("CANCELLED");
        expect((await waitForTerminal(turnId))?.status).toBe("CANCELLED");
        expect(await stepStatuses(runId)).toMatchObject({ "step-a": "canceled", "step-b": "skipped" });
        expect(observations.at(-1)).toMatchObject({
            runId,
            status: "partial",
            steps: [{ id: "step-a", status: "canceled" }, {}, { id: "step-c", status: "completed" }],
        });
        const left = await rig.pool.query(
            `SELECT (SELECT status FROM cortex_asks WHERE run_id = $1) AS ask,
                    (SELECT count(*)::int FROM cortex_paused_work WHERE work_id = $1) AS pauses,
                    active_turn_id, run_outcome
               FROM cortex_analysis_threads WHERE thread_id = $2`,
            [runId, agentThread],
        );
        expect(left.rows).toEqual([{ ask: "aborted", pauses: 0, active_turn_id: null, run_outcome: "failed" }]);
    },
    TIMEOUT_MS,
);

it(
    "keeps the completed step of a run whose body fails after it, and tells the thread of the launch",
    async () => {
        const threadId = "thread-early-end";
        (await createThreadStore(rig.pool).createThread({ threadId, analysisId: ANALYSIS_ID, userId: "owner" }))._unsafeUnwrap();
        const { runId } = await launch(await newPlan(), failsAfterStep, { threadId });
        expect(await endOf(runId)).toBe("ERROR");

        expect(await rowOf(runId)).toMatchObject({ status: "partial", error: RUN_BODY_FAILED });
        const { rows } = await rig.pool.query("SELECT kind, payload->>'error' AS error FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        expect(rows).toEqual([{ kind: "run.failed", error: RUN_BODY_FAILED }]);
    },
    TIMEOUT_MS,
);

it(
    "ends a run whose workflow DBOS gave up at the next launch of its plan, under the session of the launch",
    async () => {
        const planId = await newPlan();
        const { runId } = await launch(planId, givenUp);
        expect(await endOf(runId)).toBe("MAX_RECOVERY_ATTEMPTS_EXCEEDED");

        const next = await launch(planId, waits, { user: "a-colleague" });

        expect(next.started).toBe(true);
        expect(next.runId).not.toBe(runId);
        expect(await rowOf(runId)).toMatchObject({ status: "failed", error: DEAD_RUN_REASON });
        expect(ends.get(runId)).toEqual(["close:error:a-colleague", `revoke under the caller:${DEAD_RUN_REASON}`]);
        await DBOS.cancelWorkflow(next.runId);
    },
    TIMEOUT_MS,
);

it(
    "keeps a run whose workflow still runs",
    async () => {
        const planId = await newPlan();
        const { runId } = await launch(planId, waits);

        expect(await launch(planId, waits)).toEqual({ runId, started: false });
        expect(await rowOf(runId)).toMatchObject({ status: "running" });
        expect(ends.get(runId)).toBeUndefined();
        await DBOS.cancelWorkflow(runId);
    },
    TIMEOUT_MS,
);
