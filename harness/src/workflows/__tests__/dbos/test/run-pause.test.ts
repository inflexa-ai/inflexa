import { singleCatalog } from "../../../../catalog/owner.js";
/**
 * The pause of a run (work-pause spec), against the real engine.
 *
 * The production parent (`runExecuteAnalysisBody`) runs over a stubbed deps bundle, and each child runs the real
 * body of a sandbox step (`runSandboxStepBody`) over a fake sandbox client, a fake artifact registry, and a scripted
 * model for each step. A cause of a pause waits in the workflow that meets it: a step in its own workflow, and the
 * charge gate in the parent. The tests read the rows of `cortex_paused_work`, the run row, and the step rows, and
 * they resume the run through the host surface.
 *
 *   - A failed model request of a step with the status 402 pauses the step. Its sibling completes, the run row stays
 *     `running`, and the resume completes the run.
 *   - A refused charge with the suspend flag pauses the run before any step, and the charge opens again after the
 *     resume.
 *   - A refused registration with the suspend flag pauses the step at the gate, and the step calls
 *     the gate again after the resume.
 *   - The text `budget_exceeded` in a failed request with the status 400 never pauses: the step fails.
 *   - A host refuses the catalog of a run whose mandate a pause suspended. A recovery during the pause
 *     fails no step of the run, and the resume completes the run.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { APICallError } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { noDeadRun } from "../../../../__tests__/setup/run-launcher.js";
import { makeFakeWorkspaceFs } from "../../../../agents/sandbox/__fixtures__/deps.js";
import { createLocalRunAuthorizer } from "../../../../auth/local-run-authorizer.js";
import { createWork } from "../../../../app/work.js";
import { retryRun, type RetryRunInput } from "../../../../app/retry-run.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import type { RunChargeOutcome } from "../../../../billing/run-charge.js";
import { createInMemoryCatalog, testCatalogServices, testRunSetup, TEST_RUN_MODELS } from "../../../../catalog/memory.js";
import { CredentialRefused, HostOutage } from "../../../../catalog/sign-in.js";
import type { ArtifactRegistry } from "../../../../execution/artifact-registry.js";
import { createAgentInstances, type AgentInstances } from "../../../../agents/instances.js";
import { createThreadWatches, readThread, type ThreadEvent } from "../../../../app/thread-stream.js";
import type { RunAuthorizer } from "../../../../execution/run-authorizer.js";
import { createRunCanceler } from "../../../../execution/run-canceler.js";
import { createDbosRunLauncher } from "../../../../execution/dbos-run-launcher.js";
import { RUN_AGENT_OUTCOME_TOPIC } from "../../../../agents/run-agent-turn.js";
import { defaultKindRegistry, renderItems } from "../../../../inbox/kinds.js";
import { takeItems } from "../../../../inbox/items.js";
import { withTransaction } from "../../../../lib/db-result.js";
import type { GateFailure } from "../../../../lib/hooks.js";
import { unwrapOrThrow } from "../../../../lib/result.js";
import { insertRunAgent, runAgentThreadIdOf, stepThreadIdOf } from "../../../../state/agent-instances.js";
import { createPostgresMemory } from "../../../../memory/postgres-memory.js";
import { unusedChatProvider } from "../../../../providers/__fixtures__/chat-provider.js";
import type { SandboxClient } from "../../../../sandbox/client.js";
import { fakeLeases, leaseOverClient } from "../../../../sandbox/__fixtures__/leases.js";
import type { SandboxRef } from "../../../../sandbox/types.js";
import type { AnalysisStep } from "../../../../schemas/workflow-state.js";
import {
    insertRun,
    queryFilesNotStored,
    queryRun,
    queryRunsByAnalysis,
    queryStepsByRun,
    updateRunStatus,
    upsertAnalysis,
    upsertPlan,
} from "../../../../state/index.js";
import { queryAnalysisTimeline, type TimelineEvent } from "../../../../state/timeline.js";
import { queryPausesOfWork, type PauseRecord } from "../../../../state/paused-work.js";
import { reply, scriptedModel, text, type ScriptedFailure, type ScriptStep } from "../../../../testing.js";
import { runExecuteAnalysisBody, type ExecuteAnalysisDeps, type ExecuteAnalysisInput, type ExecuteAnalysisResult } from "../../../execute-analysis.js";
import { runSandboxStepBody, type SandboxStepDeps, type SandboxStepInput, type SandboxStepResult } from "../../../sandbox-step.js";
import { createReadAccess } from "../../../../workspace/read-access.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../../workspace/project-view.js";
import { diskReads, readAccessOver } from "../../../../workspace/__fixtures__/read-access.js";

/** The deps of a work surface in this file: a local run authorizer, and the stops that a test does not reach. */
const WORK_DEPS = {
    runAuthorizer: createLocalRunAuthorizer(),
    stopTurn: () => Promise.reject(new Error("no turn stops in this file")),
    runCanceler: { cancel: () => Promise.reject(new Error("no run stops in this file")) },
    stopProfile: () => Promise.reject(new Error("no profile stops in this file")),
};

// Reopen the registration window if an earlier test file already launched
// the shared DBOS engine: a plain shutdown (no `deregister`) keeps every
// prior registration and lets this module's top-level `registerWorkflow`
// calls through; `beforeAll` relaunches via `DBOS.launch()`.
if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

const AGENT_ID = "analyst";

/**
 * The replies of a step whose task and post-step continuations each end on their first reply. A step with no
 * artifact sends no metadata request, thus it leaves one reply unused.
 */
const ONE_REPLY_STEP_REQUESTS = 3;
const completesStep = (): ScriptStep[] => Array.from({ length: ONE_REPLY_STEP_REQUESTS }, () => reply([text("done")]));

const failedRequest = (statusCode: number, message: string): ScriptedFailure => ({
    fail: new APICallError({ message, url: "https://model.test/v1/messages", requestBodyValues: {}, statusCode, isRetryable: false }),
});

const PAYMENT_REQUIRED = failedRequest(402, "Payment Required");

const SANDBOX_REF: SandboxRef = { sandboxId: "sbx-run-pause", host: "127.0.0.1", port: 8765, backend: "docker" };

/** The values of one run: the deps of its steps and of its parent, and what the fakes saw. */
type RunCase = {
    readonly analysisId: string;
    readonly stepIds: readonly string[];
    readonly scripts: ReadonlyMap<string, ReturnType<typeof scriptedModel>>;
    readonly sandboxClient: SandboxClient;
    readonly artifactRegistry: ArtifactRegistry;
    readonly runCharge: ExecuteAnalysisDeps["runCharge"];
    /** The agent instances of the steps. Absent: a step claims no thread. */
    readonly instances?: AgentInstances;
    /** The mandate of the run, for a host that refuses each catalog of the run while it is suspended, and counts the refusals. Absent: the host refuses none. */
    readonly mandate?: { suspended: boolean; refusals: number };
    /** Which body gets a refusal of its project view while the mandate is suspended. Absent: none. */
    readonly refusedView?: "run" | "step";
    /** The service of the host that does not answer while `down`, and the reads that failed. Absent: each one answers. */
    readonly outage?: { readonly of: "catalog" | "run-view" | "step-view"; down: boolean; failures: number };
    /** The steps that a step waits for. Absent: none. */
    readonly dependsOn?: Readonly<Record<string, readonly string[]>>;
    /** The delays of the timer of an outage in a step. Absent: the default. */
    readonly retryDelaysMs?: readonly number[];
    /** Runs before each release of the machine of a step, thus a test can stop a process there. Absent: nothing. */
    readonly beforeRelease?: () => Promise<void>;
    /** The ids of the steps whose child workflow started, in start order. */
    readonly childStarts: string[];
    /** The ids of the steps whose body ended, one for each execution. */
    readonly childEnds: string[];
    /** The body of the run ended. */
    bodyEnded: boolean;
    /** The charge closes and the revokes, in order. */
    readonly ends: string[];
};

const cases = new Map<string, RunCase>();
let rig: DbosTestRig;
let workspaceRoot: string;

function caseOf(runId: string): RunCase {
    const found = cases.get(runId);
    if (found === undefined) throw new Error(`no case for the run ${runId}`);
    return found;
}

/** The authorizer of a host that suspends and renews the mandate of the run. */
function mandateAuthorizer({ mandate }: RunCase): RunAuthorizer {
    const set = (suspended: boolean) => () => {
        if (mandate !== undefined) mandate.suspended = suspended;
        return okAsync(undefined);
    };
    return { ...createLocalRunAuthorizer(), suspend: set(true), renew: set(false) };
}

/** Does the service not answer now? A true answer counts as one failed read. */
function outageOf({ outage }: RunCase, service: "catalog" | "run-view" | "step-view"): boolean {
    if (outage?.down !== true || outage.of !== service) return false;
    outage.failures += 1;
    return true;
}

/** The project view of the host for one body of the run. */
function viewOf(current: RunCase, body: "run" | "step"): Promise<ProjectView> {
    if (outageOf(current, `${body}-view`)) return Promise.reject(new HostOutage("the service restarts"));
    const { mandate } = current;
    if (mandate?.suspended !== true || current.refusedView !== body) return Promise.resolve(EMPTY_PROJECT_VIEW);
    mandate.refusals += 1;
    return Promise.reject(new CredentialRefused("the mandate is suspended"));
}

function stepDeps(current: RunCase, stepId: string): SandboxStepDeps {
    const script = current.scripts.get(stepId);
    if (script === undefined) throw new Error(`no script for the step ${stepId}`);
    const services = testCatalogServices(createInMemoryCatalog());
    const leases = fakeLeases(leaseOverClient(current.sandboxClient, SANDBOX_REF));
    return {
        pool: rig.pool,
        runAuthorizer: mandateAuthorizer(current),
        provider: script.provider,
        embedding: { dimensions: 3, embed: (texts: readonly string[]) => okAsync(texts.map(() => [0, 0, 0])) },
        leases: {
            ...leases,
            release: async (...args) => {
                await current.beforeRelease?.();
                await leases.release(...args);
            },
        },
        artifactRegistry: current.artifactRegistry,
        pauseRetryDelaysMs: current.retryDelaysMs,
        instances: current.instances,
        workspaceFs: {
            ...makeFakeWorkspaceFs(),
            readAccess: createReadAccess(
                diskReads({ resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot), resolveProjectView: () => viewOf(current, "step") }),
            ),
        },
        resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
        model: "test-step-model",
        services: {
            ...services,
            catalogs: {
                for: (owner, session) => {
                    if (outageOf(current, "catalog")) throw new HostOutage("the service restarts");
                    if (current.mandate?.suspended === true) {
                        current.mandate.refusals += 1;
                        throw new CredentialRefused("the mandate is suspended");
                    }
                    return services.catalogs.for(owner, session);
                },
            },
        },
        agentDeps: { provider: script.provider, pool: rig.pool, toolchainSource: "store", workspaceFs: makeFakeWorkspaceFs(), model: "test-step-model" },
        resolveStepDir: (input) => Promise.resolve(join(workspaceRoot, "runs", input.runId, input.stepId)),
    };
}

const sandboxStep = DBOS.registerWorkflow(
    async (input: SandboxStepInput): Promise<SandboxStepResult> => {
        const current = caseOf(input.runId);
        current.childStarts.push(input.stepId);
        try {
            return await runSandboxStepBody(input, stepDeps(current, input.stepId));
        } finally {
            current.childEnds.push(input.stepId);
        }
    },
    { name: "run-pause-sandbox-step" },
);

const kinds = defaultKindRegistry();

/** The stub run agent: the wake after the end of the steps sends a report, thus the run ends. */
async function wakeRunAgent(threadId: string): Promise<void> {
    const { rows } = await rig.pool.query<{ run_id: string }>(
        "SELECT t.run_id FROM cortex_analysis_threads t JOIN cortex_inbox_items i ON i.thread_id = t.thread_id WHERE t.thread_id = $1 AND i.kind = 'run.steps.ended'",
        [threadId],
    );
    const runId = rows[0]?.run_id;
    if (runId === undefined) return;
    const outcome = { status: "reported", reason: "The steps ended.", findings: [], text: "The steps ended." };
    await DBOS.send(runId, outcome, RUN_AGENT_OUTCOME_TOPIC, `outcome:${runId}`);
}

function parentDeps(current: RunCase): ExecuteAnalysisDeps {
    return {
        catalogs: singleCatalog(createInMemoryCatalog()),
        runItems: { kinds, wake: wakeRunAgent },
        pool: rig.pool,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: sandboxStep,
        resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
        resolveProjectView: () => viewOf(current, "run"),
        readAccess: readAccessOver(workspaceRoot),
        memory: createPostgresMemory({ pool: rig.pool }),
        synthesisModel: "test-model",
        runCharge: current.runCharge,
        runAuthorizer: {
            authorize() {
                throw new Error("runAuthorizer.authorize not exercised");
            },
            revoke(_runSession, reason) {
                current.ends.push(`revoke:${reason}`);
                return okAsync(undefined);
            },
            revokeByMandateId: () => okAsync(undefined),
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        },
    };
}

function planStep(id: string, dependsOn: readonly string[] = []): AnalysisStep {
    return {
        id,
        name: id,
        track: "T1",
        step_type: "analysis",
        question: "noop",
        acceptance_criteria: ["noop"],
        depends_on: [...dependsOn],
        status: "pending",
        agent: AGENT_ID,
        maxSteps: 10,
    };
}

const parent = DBOS.registerWorkflow(
    async (input: { analysisId: string; planId: string } & Partial<Pick<ExecuteAnalysisInput, "reusedStepRunById">>): Promise<ExecuteAnalysisResult> => {
        const runId = DBOS.workflowID;
        if (runId === undefined) throw new Error("the run has no workflow id");
        const current = caseOf(runId);
        try {
            return await runExecuteAnalysisBody(
                {
                    setup: testRunSetup([AGENT_ID]),
                    analysisId: input.analysisId,
                    planId: input.planId,
                    planSummary: "test plan",
                    threadId: null,
                    steps: current.stepIds.map((id) => ({ id, depends_on: [...(current.dependsOn?.[id] ?? [])] })),
                    planStepById: Object.fromEntries(current.stepIds.map((id) => [id, planStep(id, current.dependsOn?.[id])])),
                    agentByStepId: Object.fromEntries(current.stepIds.map((id) => [id, AGENT_ID])),
                    synthesisEnabled: false,
                    reusedStepRunById: input.reusedStepRunById,
                    runSession: {
                        identity: { user: "u-1", org: "org-1" },
                        scope: { kind: "analysis", analysisId: input.analysisId, projectId: "p1" },
                        provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                        runFrame: { runId },
                        auth: makeLocalAuth(),
                    },
                },
                parentDeps(current),
            );
        } finally {
            current.bodyEnded = true;
        }
    },
    { name: "run-pause-execute-analysis" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("run_pause");
    workspaceRoot = await mkdtemp(join(tmpdir(), "cortex-run-pause-"));
    // Relaunch when the module-top registration-window bounce stopped the
    // engine; a no-op when the rig's lazy launch above did the launching.
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

function sandboxClientOf(spawn: SandboxClient["createSandbox"]): SandboxClient {
    return {
        createSandbox: spawn,
        exec: () => Promise.reject(new Error("exec: the steps run a tool-less agent")),
        isAlive: () => Promise.resolve({ alive: true, oomKilled: false }),
        isAliveById: () => Promise.resolve({ alive: true, oomKilled: false }),
        teardown: () => Promise.resolve(undefined),
        teardownById: () => Promise.resolve(undefined),
        waitUntilGone: () => Promise.resolve(undefined),
        listManagedSandboxes: () => Promise.resolve([]),
        toolchainSource: "store",
        resourceLimits: { maxCpu: 4, maxMemoryGb: 16, maxGpuCount: 0 },
    };
}

const acceptingRegistry: ArtifactRegistry = {
    register: () => okAsync({ registered: [], failed: [], failedCount: 0 }),
    sync: () => okAsync(undefined),
};

/** Make the analysis, the plan, and the run row, and the case of the run. The run id is the id of the parent workflow. */
async function prepareRun(
    prefix: string,
    values: Partial<
        Pick<
            RunCase,
            | "sandboxClient"
            | "artifactRegistry"
            | "runCharge"
            | "instances"
            | "mandate"
            | "refusedView"
            | "outage"
            | "dependsOn"
            | "retryDelaysMs"
            | "beforeRelease"
        >
    > & {
        readonly scripts: Readonly<Record<string, readonly ScriptStep[]>>;
    },
): Promise<{ runId: string; planId: string; current: RunCase }> {
    const runId = rig.nextWorkflowId(`${prefix}-`);
    const analysisId = `a-${runId}`;
    const planId = `pln-${runId.slice(-8)}`;
    const stepIds = Object.keys(values.scripts);
    (await upsertAnalysis(rig.pool, analysisId, null))._unsafeUnwrap();
    (
        await upsertPlan(rig.pool, {
            planId,
            analysisId,
            plan: {
                title: "Test plan",
                analytical_narrative: "Run the unfinished steps",
                steps: stepIds.map((id) => planStep(id, values.dependsOn?.[id])),
                created_at: "2026-01-01T00:00:00Z",
            },
        })
    )._unsafeUnwrap();
    (await insertRun(rig.pool, { runId, analysisId, planId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    unwrapOrThrow(await withTransaction(rig.pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })));
    const ends: string[] = [];
    const current: RunCase = {
        analysisId,
        stepIds,
        scripts: new Map(Object.entries(values.scripts).map(([stepId, script]) => [stepId, scriptedModel(script)])),
        sandboxClient: values.sandboxClient ?? sandboxClientOf(() => okAsync(SANDBOX_REF)),
        artifactRegistry: values.artifactRegistry ?? acceptingRegistry,
        runCharge: values.runCharge ?? {
            open: () => okAsync(undefined),
            close: ({ outcome }: { outcome: RunChargeOutcome }) => {
                ends.push(`close:${outcome.kind}`);
                return okAsync(undefined);
            },
        },
        instances: values.instances,
        mandate: values.mandate,
        refusedView: values.refusedView,
        outage: values.outage,
        dependsOn: values.dependsOn,
        retryDelaysMs: values.retryDelaysMs,
        beforeRelease: values.beforeRelease,
        childStarts: [],
        childEnds: [],
        bodyEnded: false,
        ends,
    };
    cases.set(runId, current);
    return { runId, planId, current };
}

async function waitFor<T>(what: string, read: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await sleep(50);
    }
}

/** Does the workflow wait in a `recv`? DBOS records the deadline of the wait as a sleep before it waits. */
async function recordsItsDeadline(workflowId: string): Promise<boolean> {
    const { rowCount } = await rig.pool.query("SELECT FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = 'DBOS.sleep'", [workflowId]);
    return (rowCount ?? 0) > 0;
}

/** The one row of a pause of the run in the state `paused`. */
async function waitForPause(current: RunCase, runId: string): Promise<PauseRecord> {
    return waitFor(`the pause of ${runId}`, async () => {
        const rows = (await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap();
        return rows.find((row) => row.state === "paused");
    });
}

async function analysisStatus(analysisId: string): Promise<string | undefined> {
    const { rows } = await rig.pool.query<{ status: string }>("SELECT status FROM cortex_analysis_state WHERE analysis_id = $1", [analysisId]);
    return rows[0]?.status;
}

function sessionOf(analysisId: string): Parameters<ReturnType<typeof createWork>["resume"]>[0] {
    return { identity: { user: "u-1", org: "org-1" }, scope: { kind: "analysis", analysisId, projectId: "p1" }, auth: makeLocalAuth() };
}

async function resume(current: RunCase, runId: string): Promise<void> {
    expect(await createWork({ pool: rig.pool, ...WORK_DEPS }).resume(sessionOf(current.analysisId), runId)).toEqual({ kind: "resumed", workflows: 1 });
}

async function pausesInTimeline({ analysisId }: RunCase): Promise<readonly TimelineEvent[]> {
    return (await queryAnalysisTimeline(rig.pool, analysisId, { limit: 10, kinds: new Set(["runPaused"]) }))._unsafeUnwrap().events;
}

describe("the pause of a run", () => {
    it("lists a running run with no waits as active work", async () => {
        const runId = rig.nextWorkflowId("run-active-");
        const analysisId = `a-${runId}`;
        (await upsertAnalysis(rig.pool, analysisId, null))._unsafeUnwrap();
        (await insertRun(rig.pool, { runId, analysisId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        expect(await createWork({ pool: rig.pool, ...WORK_DEPS }).list(analysisId)).toEqual([
            { workId: runId, kind: "run", analysisId, userId: null, waiting: [] },
        ]);
    });

    it("a stop of a paused run cancels it, and the run leaves the active work", async () => {
        const { runId, planId, current } = await prepareRun("run-pause-stop", {
            scripts: { S1: [failedRequest(402, "Payment Required"), ...completesStep()] },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        const row = await waitForPause(current, runId);

        const runCanceler = createRunCanceler({ pool: rig.pool, runCharge: current.runCharge, runAuthorizer: createLocalRunAuthorizer() });
        const surface = createWork({ pool: rig.pool, ...WORK_DEPS, runCanceler });
        expect(await surface.list(current.analysisId)).toMatchObject([
            { workId: runId, kind: "run", waiting: [{ workflowId: row.workflowId, state: "paused" }] },
        ]);
        expect(await surface.stop(sessionOf(current.analysisId), runId)).toMatchObject({ kind: "stopped", work: { workId: runId, kind: "run" } });

        await expect(handle.getResult()).rejects.toThrow("has been cancelled");
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("canceled");
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
        expect(await surface.list(current.analysisId)).toEqual([]);
    });

    it("a step whose model request fails with a 402 pauses, its sibling completes, and a resume completes the run", async () => {
        const { runId, planId, current } = await prepareRun("run-pause-step", {
            scripts: { S1: [failedRequest(402, "Payment Required"), ...completesStep()], S2: completesStep() },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        const row = await waitForPause(current, runId);
        expect(row).toMatchObject({ workId: runId, workKind: "run", analysisId: current.analysisId, cause: { kind: "host", reason: "payment_required" } });
        expect(row.workflowId).not.toBe(runId);
        expect(row.waiter).toEqual({ kind: "step", stepId: "S1" });
        // The sibling goes on during the pause of S1.
        const steps = await waitFor("the end of the sibling", async () => {
            const rows = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap();
            return rows.find((step) => step.stepId === "S2")?.status === "completed" ? rows : undefined;
        });
        expect(steps.find((step) => step.stepId === "S1")?.status).toBe("running");
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("running");
        expect((await DBOS.getWorkflowStatus(row.workflowId))?.status).toBe("PENDING");
        expect(current.ends).toEqual([]);

        // Only the launcher resumes a run: a second person is refused, and the step still waits.
        const other = { ...sessionOf(current.analysisId), identity: { user: "u-2", org: "org-1" } };
        expect(await createWork({ pool: rig.pool, ...WORK_DEPS }).resume(other, runId)).toEqual({
            kind: "refused",
            reason: "only the person who started the work resumes it",
        });
        expect((await DBOS.getWorkflowStatus(row.workflowId))?.status).toBe("PENDING");

        await resume(current, runId);
        const result = await handle.getResult();

        expect(result.status).toBe("completed");
        expect([...result.completedSteps].sort()).toEqual(["S1", "S2"]);
        // The resumed step sent the failed request again with the same messages, thus it made one request more than its sibling.
        const calls = current.scripts.get("S1")?.calls ?? [];
        expect(calls).toHaveLength((current.scripts.get("S2")?.calls.length ?? 0) + 1);
        expect(calls[1]?.prompt).toEqual(calls[0]?.prompt);
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("completed");
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
        expect(current.ends).toEqual(["close:ok", "revoke:workflow-completed"]);
        expect(await analysisStatus(current.analysisId)).toBe("active");
    }, 60_000);

    it("gives the live turn of a step to a read with no cursor and to a read from the start of its thread, and then its end", async () => {
        const watches = createThreadWatches();
        const { runId, planId, current } = await prepareRun("run-pause-step-stream", {
            scripts: { S1: [failedRequest(402, "Payment Required"), ...completesStep()] },
            instances: createAgentInstances({
                pool: rig.pool,
                kinds,
                watches,
                wake: () => Promise.resolve(),
                stillRuns: () => Promise.resolve(true),
            }),
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        const row = await waitForPause(current, runId);
        const stepThread = stepThreadIdOf(runAgentThreadIdOf(runId), "S1");

        const controller = new AbortController();
        const start = { turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 };
        const reads = [undefined, start].map((after) => {
            const events: ThreadEvent[] = [];
            const done = (async () => {
                for await (const event of readThread({ pool: rig.pool, kinds, watches, fallbackMs: 50 }, stepThread, { after, signal: controller.signal }))
                    events.push(event);
            })();
            return { events, done };
        });
        const turnEventsOf = (events: readonly ThreadEvent[]): string[] =>
            events.flatMap((event) => (event.type === "turn-started" || event.type === "turn-ended" ? [`${event.type}:${event.turnId}`] : []));
        try {
            for (const read of reads) {
                await waitFor("the start of the turn of the step", () => Promise.resolve(turnEventsOf(read.events)[0]));
                expect(turnEventsOf(read.events)).toEqual([`turn-started:${row.workflowId}`]);
            }

            await resume(current, runId);
            expect((await handle.getResult()).status).toBe("completed");
            for (const read of reads) {
                await waitFor("the end of the turn of the step", () => Promise.resolve(turnEventsOf(read.events)[1]));
                expect(turnEventsOf(read.events)).toEqual([`turn-started:${row.workflowId}`, `turn-ended:${row.workflowId}`]);
            }
        } finally {
            controller.abort();
            await Promise.all(reads.map((read) => read.done));
        }
    }, 60_000);

    it("two steps of one run that wait in paused each name their step, and the timeline keeps one pause of the run", async () => {
        const { runId, planId, current } = await prepareRun("run-pause-two-steps", {
            scripts: { S1: [failedRequest(402, "Payment Required"), ...completesStep()], S2: [failedRequest(402, "Payment Required"), ...completesStep()] },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        const rows = await waitFor("the pauses of both steps", async () => {
            const found = (await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap();
            return found.length === 2 ? found : undefined;
        });
        expect(rows.map((row) => row.waiter).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
            { kind: "step", stepId: "S1" },
            { kind: "step", stepId: "S2" },
        ]);

        expect(await createWork({ pool: rig.pool, ...WORK_DEPS }).resume(sessionOf(current.analysisId), runId)).toEqual({ kind: "resumed", workflows: 2 });
        const result = await handle.getResult();
        expect(result.status).toBe("completed");
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
        expect(await pausesInTimeline(current)).toMatchObject([{ kind: "runPaused", runId, planId, cause: "host" }]);

        for (const stepId of ["S1", "S2"]) {
            const child = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap().find((step) => step.stepId === stepId)?.childWorkflowId;
            if (child === null || child === undefined) throw new Error(`the step ${stepId} has no child workflow`);
            const parts: { type?: unknown; state?: unknown; waiter?: unknown }[] = [];
            for await (const part of DBOS.readStream<{ type?: unknown; state?: unknown; waiter?: unknown }>(child, "events")) parts.push(part);
            const pauseParts = parts.filter((part) => part.type === "data-pause");
            expect(pauseParts.map((part) => part.state)).toEqual(["paused", "running"]);
            expect(pauseParts.map((part) => part.waiter)).toEqual([
                { kind: "step", stepId },
                { kind: "step", stepId },
            ]);
        }
    }, 60_000);

    /**
     * Start a run whose step S1 waits in `paused` and whose step S2 waits for its first reply, and recover the run and
     * its steps. A resume of a `PENDING` workflow writes the row that the recovery at a launch writes: a new execution
     * owns the workflow and replays it, and each write of the old one fails. At the end, the host refused the build of
     * each recovered step one time, and the old execution of S2 ended.
     */
    async function recoverDuringPause(prefix: string): Promise<{ runId: string; current: RunCase; row: PauseRecord; sibling: string }> {
        const asked = Promise.withResolvers<undefined>();
        const openRequest = Promise.withResolvers<never>();
        const mandate = { suspended: false, refusals: 0 };
        const { runId, planId, current } = await prepareRun(prefix, {
            mandate,
            scripts: {
                // The pause suspends the mandate of both steps, thus the sibling builds its agent first.
                S1: [() => asked.promise.then(() => PAYMENT_REQUIRED), ...completesStep()],
                S2: [
                    () => {
                        asked.resolve(undefined);
                        return openRequest.promise;
                    },
                    ...completesStep(),
                ],
            },
        });
        await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        const row = await waitForPause(current, runId);
        await waitFor("the suspension of the mandate", () => Promise.resolve(mandate.suspended || undefined));
        // An execution that still records its pause ends at once on the resume, because it lost its workflow.
        await waitFor("the wait of the paused step", async () => ((await recordsItsDeadline(row.workflowId)) ? true : undefined));
        const sibling = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap().find((step) => step.stepId === "S2")?.childWorkflowId;
        if (sibling === null || sibling === undefined) throw new Error("the sibling has no workflow");

        for (const workflowId of [runId, row.workflowId, sibling]) await DBOS.resumeWorkflow(workflowId);
        await waitFor("the refused builds of the recovered steps", () => Promise.resolve(mandate.refusals === 2 || undefined));
        // A stop of the process ends the request of the old execution, and two open requests of one workflow are refused.
        openRequest.reject(new Error("the process stopped"));
        await waitFor("the end of the old execution of the sibling", () => Promise.resolve(current.childEnds.includes("S2") || undefined));
        return { runId, current, row, sibling };
    }

    it("a recovery during a pause fails no step of the run, and the resume completes the run", async () => {
        const { runId, current, row, sibling } = await recoverDuringPause("run-pause-restart");

        const ends = await Promise.all([row.workflowId, sibling, runId].map((workflowId) => DBOS.getWorkflowStatus(workflowId)));
        expect(ends.map((end) => ({ status: end?.status, error: end?.error }))).toEqual(ends.map(() => ({ status: "PENDING", error: undefined })));
        expect(await waitForPause(current, runId)).toEqual(row);
        expect(current.scripts.get("S1")?.calls).toHaveLength(1);

        expect(
            await createWork({ pool: rig.pool, ...WORK_DEPS, runAuthorizer: mandateAuthorizer(current) }).resume(sessionOf(current.analysisId), runId),
        ).toEqual({
            kind: "resumed",
            workflows: 1,
        });
        const result = await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(runId).getResult();

        expect(result.status).toBe("completed");
        expect([...result.completedSteps].sort()).toEqual(["S1", "S2"]);
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
    }, 60_000);

    it("a cancel ends the wait of a recovered step with no more build, alone and with its run", async () => {
        const { runId, current, row, sibling } = await recoverDuringPause("run-pause-restart-cancel");
        const endsOf = (stepId: string): number => current.childEnds.filter((ended) => ended === stepId).length;

        // S1 still waits in `paused`, thus the credential stays suspended.
        await DBOS.cancelWorkflow(sibling);
        await waitFor("the end of the canceled sibling", () => Promise.resolve(endsOf("S2") === 2 || undefined));
        expect(await waitForPause(current, runId)).toEqual(row);
        expect(endsOf("S1")).toBe(0);

        const runCanceler = createRunCanceler({ pool: rig.pool, runCharge: current.runCharge, runAuthorizer: mandateAuthorizer(current) });
        expect((await runCanceler.cancel(runId, { ...sessionOf(current.analysisId), provenance: { agentId: "t", callPath: ["t"] } })).outcome).toBe("canceled");
        await waitFor("the end of both executions of the paused step", () => Promise.resolve(endsOf("S1") === 2 || undefined));

        expect(current.mandate?.refusals).toBe(2);
        const ends = await Promise.all([runId, row.workflowId, sibling].map((workflowId) => DBOS.getWorkflowStatus(workflowId)));
        expect(ends.map((end) => end?.status)).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
    }, 60_000);

    /**
     * Start a run whose step S3 starts while S1 waits in `paused`, under a host that refuses the view of one body. At the
     * end, the retries of the dispatch of S3 are over: the last one comes 3 s after the first refusal.
     */
    async function startDuringPause(refusedView: "run" | "step"): Promise<{ runId: string; current: RunCase; row: PauseRecord }> {
        const asked = Promise.withResolvers<undefined>();
        const suspended = Promise.withResolvers<undefined>();
        const mandate = { suspended: false, refusals: 0 };
        const { runId, planId, current } = await prepareRun(`run-pause-start-${refusedView}`, {
            mandate,
            refusedView,
            dependsOn: { S3: ["S2"] },
            scripts: {
                S1: [() => asked.promise.then(() => PAYMENT_REQUIRED), ...completesStep()],
                // S2 starts before the pause of S1 and ends after it, thus S3 starts under the suspended mandate.
                S2: [
                    () => {
                        asked.resolve(undefined);
                        return suspended.promise.then(() => reply([text("done")]));
                    },
                    ...completesStep(),
                ],
                S3: completesStep(),
            },
        });
        await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        const row = await waitForPause(current, runId);
        await waitFor("the suspension of the mandate", () => Promise.resolve(mandate.suspended || undefined));
        suspended.resolve(undefined);
        await waitFor("the refused view", () => Promise.resolve(mandate.refusals > 0 || undefined));
        await sleep(4_000);
        return { runId, current, row };
    }

    for (const refusedView of ["run", "step"] as const) {
        it(`a step that starts during a pause waits when the host refuses the view of the ${refusedView}, and the resume completes the run`, async () => {
            const { runId, current, row } = await startDuringPause(refusedView);

            expect(await waitForPause(current, runId)).toEqual(row);
            expect(
                await createWork({ pool: rig.pool, ...WORK_DEPS, runAuthorizer: mandateAuthorizer(current) }).resume(sessionOf(current.analysisId), runId),
            ).toEqual({ kind: "resumed", workflows: 1 });
            const result = await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(runId).getResult();

            expect(result).toMatchObject({ status: "completed", failedSteps: [] });
            expect([...result.completedSteps].sort()).toEqual(["S1", "S2", "S3"]);
        }, 60_000);
    }

    it("a cancel ends a run whose dispatch of a step waits for the renewal", async () => {
        const { runId, current } = await startDuringPause("run");

        const runCanceler = createRunCanceler({ pool: rig.pool, runCharge: current.runCharge, runAuthorizer: mandateAuthorizer(current) });
        expect((await runCanceler.cancel(runId, { ...sessionOf(current.analysisId), provenance: { agentId: "t", callPath: ["t"] } })).outcome).toBe("canceled");
        await waitFor("the end of the body of the run", () => Promise.resolve(current.bodyEnded || undefined));

        expect((await DBOS.getWorkflowStatus(runId))?.status).toBe("CANCELLED");
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("canceled");
        expect(current.childStarts).not.toContain("S3");
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
    }, 60_000);

    for (const of of ["run-view", "step-view"] as const) {
        it(`a step that starts during an outage of the ${of} waits, and the run completes when the host answers`, async () => {
            const outage = { of, down: true, failures: 0 };
            const { runId, planId, current } = await prepareRun(`run-outage-${of}`, { outage, scripts: { S1: completesStep() } });
            const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
            await waitFor("the failed view", () => Promise.resolve(outage.failures > 0 || undefined));
            // The retries of the dispatch end 3 s after the first failure.
            await sleep(4_000);
            outage.down = false;

            expect(await handle.getResult()).toMatchObject({ status: "completed", completedSteps: ["S1"], failedSteps: [] });
            expect(await pausesInTimeline(current)).toEqual([]);
        }, 60_000);
    }

    /** Start a run whose step waits for its first reply, and recover the step while the catalog of the host does not answer. */
    async function recoverDuringOutage(
        prefix: string,
    ): Promise<{ runId: string; current: RunCase; step: string; outage: { down: boolean; failures: number } }> {
        const outage = { of: "catalog" as const, down: false, failures: 0 };
        const asked = Promise.withResolvers<undefined>();
        const openRequest = Promise.withResolvers<never>();
        const { runId, planId, current } = await prepareRun(prefix, {
            outage,
            scripts: {
                S1: [
                    () => {
                        asked.resolve(undefined);
                        return openRequest.promise;
                    },
                    ...completesStep(),
                ],
            },
        });
        await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        await asked.promise;
        const step = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap()[0]?.childWorkflowId;
        if (step === null || step === undefined) throw new Error("the step has no workflow");

        outage.down = true;
        for (const workflowId of [runId, step]) await DBOS.resumeWorkflow(workflowId);
        await waitFor("the failed build of the recovered step", () => Promise.resolve(outage.failures > 0 || undefined));
        // A stop of the process ends the request of the old execution, and two open requests of one workflow are refused.
        openRequest.reject(new Error("the process stopped"));
        await waitFor("the end of the old execution of the step", () => Promise.resolve(current.childEnds.includes("S1") || undefined));
        return { runId, current, step, outage };
    }

    it("a step that recovers during an outage of the host waits, and the run completes when the host answers", async () => {
        const { runId, current, outage } = await recoverDuringOutage("run-outage-restart");
        outage.down = false;

        expect(await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(runId).getResult()).toMatchObject({
            status: "completed",
            completedSteps: ["S1"],
            failedSteps: [],
        });
        expect(await pausesInTimeline(current)).toEqual([]);
    }, 60_000);

    it("a cancel ends the wait of a step that recovered during an outage, with no more build", async () => {
        const { current, step, outage } = await recoverDuringOutage("run-outage-cancel");
        const failures = outage.failures;

        await DBOS.cancelWorkflow(step);
        await waitFor("the end of the canceled step", () => Promise.resolve(current.childEnds.length === 2 || undefined));
        expect(outage.failures).toBe(failures);
        expect((await DBOS.getWorkflowStatus(step))?.status).toBe("CANCELLED");
    }, 60_000);

    it("a refused charge with the suspend flag pauses the run before any step, and the steps run after the resume", async () => {
        let opens = 0;
        const ends: string[] = [];
        const { runId, planId, current } = await prepareRun("run-pause-charge", {
            scripts: { S1: completesStep() },
            runCharge: {
                open: () => {
                    opens += 1;
                    return opens === 1 ? errAsync({ reason: "no_funds", suspend: true }) : okAsync(undefined);
                },
                close: ({ outcome }) => {
                    ends.push(`close:${outcome.kind}`);
                    return okAsync(undefined);
                },
            },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        const row = await waitForPause(current, runId);
        expect(row).toMatchObject({ workflowId: runId, workId: runId, workKind: "run", waiter: { kind: "run" }, cause: { kind: "host", reason: "no_funds" } });
        expect(opens).toBe(1);
        expect(current.childStarts).toEqual([]);
        expect((await queryStepsByRun(rig.pool, runId))._unsafeUnwrap()).toEqual([]);
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("running");
        expect(await analysisStatus(current.analysisId)).toBe("active");

        await resume(current, runId);
        const result = await handle.getResult();

        expect(opens).toBe(2);
        expect(result.status).toBe("completed");
        expect(current.childStarts).toEqual(["S1"]);
        expect(ends).toEqual(["close:ok"]);
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
    }, 60_000);

    it("a refused registration with the suspend flag pauses the step, and the step registers again after the resume", async () => {
        const order: string[] = [];
        const refusal: GateFailure = { reason: "r", suspend: true };
        const { runId, planId, current } = await prepareRun("run-pause-register", {
            scripts: { S1: completesStep() },
            artifactRegistry: {
                register: () => {
                    order.push("register");
                    if (order.filter((op) => op === "register").length === 1) return errAsync(refusal);
                    return okAsync({ registered: [], failed: [], failedCount: 0 });
                },
                sync: () => {
                    order.push("sync");
                    return okAsync(undefined);
                },
            },
        });
        // An output file of the step, thus the manifest is not empty and the registration runs.
        const output = join(workspaceRoot, "runs", runId, "S1", "output");
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "result.csv"), "gene,count\nTP53,7\n");
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        const row = await waitForPause(current, runId);
        expect(row).toMatchObject({ workId: runId, workKind: "run", waiter: { kind: "step", stepId: "S1" }, cause: { kind: "host", reason: "r" } });
        expect(order).toEqual(["register", "sync"]);

        await resume(current, runId);
        const result = await handle.getResult();

        expect(result.status).toBe("completed");
        expect(order).toEqual(["register", "sync", "register", "sync"]);
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
    }, 60_000);

    /** A run with one step, whose registration meets each outcome in order, and then passes. */
    async function registering(prefix: string, retryDelaysMs: readonly number[], outcomes: readonly GateFailure[]) {
        const left = [...outcomes];
        const { runId, planId, current } = await prepareRun(prefix, {
            scripts: { S1: completesStep() },
            retryDelaysMs,
            artifactRegistry: {
                register: () => {
                    const failure = left.shift();
                    return failure === undefined ? okAsync({ registered: [], failed: [], failedCount: 0 }) : errAsync(failure);
                },
                sync: () => okAsync(undefined),
            },
        });
        const output = join(workspaceRoot, "runs", runId, "S1", "output");
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "result.csv"), "gene,count\nTP53,7\n");
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        const pauseOf = (state: PauseRecord["state"], attempt: number): Promise<PauseRecord> =>
            waitFor(`${state} with the attempt ${attempt}`, async () =>
                (await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))
                    ._unsafeUnwrap()
                    .find((row) => row.state === state && row.attempt === attempt),
            );
        return { runId, current, handle, pauseOf, left };
    }

    const STORAGE_OUTAGE: GateFailure = { reason: "10.0.0.7 does not answer", suspend: false, transient: true, code: "storage_unavailable" };

    it("an outage of the storage at the end of a step waits on the timer, and the agent does not run again", async () => {
        const { current, handle, pauseOf, left } = await registering("run-pause-storage", [1_000], [STORAGE_OUTAGE, STORAGE_OUTAGE]);

        for (const attempt of [0, 1]) {
            expect(await pauseOf("retrying", attempt)).toMatchObject({
                waiter: { kind: "step", stepId: "S1" },
                cause: { kind: "host", reason: "storage_unavailable" },
            });
        }

        expect((await handle.getResult()).status).toBe("completed");
        expect(left).toEqual([]);
        expect(current.scripts.get("S1")?.calls).toHaveLength(completesStep().length);
    }, 60_000);

    it("a hold and a resume of the wait for the storage start the count of the retries again", async () => {
        const { runId, current, handle, pauseOf } = await registering(
            "run-pause-storage-hold",
            [500, 60_000],
            [STORAGE_OUTAGE, STORAGE_OUTAGE, STORAGE_OUTAGE],
        );
        await pauseOf("retrying", 1);

        const surface = createWork({ pool: rig.pool, ...WORK_DEPS });
        expect(await surface.hold(sessionOf(current.analysisId), runId)).toEqual({ kind: "held", workflows: 1 });
        await pauseOf("paused", 1);
        await resume(current, runId);

        await pauseOf("retrying", 0);
        expect((await handle.getResult()).status).toBe("completed");
    }, 60_000);

    for (const [name, refusal, state] of [
        ["an outage of the storage", STORAGE_OUTAGE, "retrying"],
        ["a refusal with the suspend flag", { reason: "r", suspend: true }, "paused"],
    ] as const) {
        it(`a restart during the wait for ${name} keeps the wait and the work of the agent, also when the gate answers again`, async () => {
            const { runId, current, pauseOf } = await registering("run-pause-storage-restart", [600_000], [refusal]);
            const row = await pauseOf(state, 0);
            await waitFor("the recorded wait", async () => ((await recordsItsDeadline(row.workflowId)) ? true : undefined));

            for (const workflowId of [runId, row.workflowId]) await DBOS.resumeWorkflow(workflowId);
            await waitFor("the recovered step", () => Promise.resolve(current.childStarts.length === 2 || undefined));
            await resume(current, runId);

            expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(runId).getResult()).status).toBe("completed");
            expect(current.scripts.get("S1")?.calls).toHaveLength(completesStep().length);
        }, 60_000);
    }

    const REFUSED: GateFailure = { reason: "r", suspend: false };
    const NOT_STORED = { path: "runs/r/S1/work/a.csv", error: "The file is a link to a place outside of the step." };
    for (const [name, first, later, end] of [
        ["a registration that passed, when the host then suspends", undefined, { reason: "r", suspend: true }, "completed"],
        ["a registration that passed, when the storage then does not answer", undefined, STORAGE_OUTAGE, "completed"],
        ["a registration that failed, when the host then answers", REFUSED, undefined, "failed"],
    ] as const) {
        it(`a restart after ${name}, keeps the outcome and registers nothing again`, async () => {
            const released = Promise.withResolvers<undefined>();
            const stopped = Promise.withResolvers<never>();
            let releases = 0;
            let registrations = 0;
            const { runId, planId, current } = await prepareRun("run-registered-restart", {
                scripts: { S1: completesStep() },
                beforeRelease: async () => {
                    releases += 1;
                    if (releases > 1) return;
                    released.resolve(undefined);
                    await stopped.promise;
                },
                artifactRegistry: {
                    register: () => {
                        registrations += 1;
                        const failure = registrations === 1 ? first : later;
                        return failure === undefined ? okAsync({ registered: [], failed: [], failedCount: 0, notCounted: [NOT_STORED] }) : errAsync(failure);
                    },
                    sync: () => okAsync(undefined),
                },
            });
            const output = join(workspaceRoot, "runs", runId, "S1", "output");
            await mkdir(output, { recursive: true });
            await writeFile(join(output, "result.csv"), "gene,count\nTP53,7\n");
            await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
            await released.promise;
            const step = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap()[0]?.childWorkflowId;
            if (step === null || step === undefined) throw new Error("the step has no workflow");

            for (const workflowId of [runId, step]) await DBOS.resumeWorkflow(workflowId);
            const outcome = await waitFor("the end or a wait of the run", async () => {
                const waits = (await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap();
                if (waits.length > 0) return "waits";
                const status = (await queryRun(rig.pool, runId))._unsafeUnwrap()?.status;
                return status === "running" ? undefined : status;
            });
            stopped.reject(new Error("the process stopped"));
            await waitFor("the end of the old execution of the step", () => Promise.resolve(current.childEnds.length === 2 || undefined));

            expect({ outcome, registrations }).toEqual({ outcome: end, registrations: 1 });
            await DBOS.retrieveWorkflow(runId).getResult();
            const stored = (await queryFilesNotStored(rig.pool, current.analysisId, [{ runId, stepId: "S1" }]))._unsafeUnwrap();
            expect(stored.flatMap((row) => row.files)).toEqual(end === "completed" ? [NOT_STORED] : []);
            const outputs: unknown[] = [];
            for await (const part of DBOS.readStream<{ type: string; files: { path: string }[] }>(step, "events"))
                if (part.type === "data-step-output") outputs.push(part.files.map((file) => file.path));
            expect(outputs).toEqual(end === "completed" ? [["output/result.csv"]] : []);
        }, 60_000);
    }

    it("a failed registration with no transient flag fails the step", async () => {
        const { handle } = await registering("run-pause-storage-final", [500], [{ reason: "r", suspend: false, code: "storage_unavailable" }]);

        expect(await handle.getResult()).toMatchObject({ status: "failed", failedSteps: ["S1"] });
    }, 60_000);

    it("the next step reads the files that are not stored in its first message", async () => {
        const missing = { path: "runs/r/S1/work/a.csv", error: "The file is a link to a place outside of the step." };
        const { runId, planId, current } = await prepareRun("run-not-stored", {
            scripts: { S1: completesStep(), S2: completesStep() },
            dependsOn: { S2: ["S1"] },
            artifactRegistry: {
                register: ({ stepId }) => okAsync({ registered: [], failed: [], failedCount: 0, notCounted: stepId === "S1" ? [missing] : undefined }),
                sync: () => okAsync(undefined),
            },
        });
        const output = join(workspaceRoot, "runs", runId, "S1", "output");
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "result.csv"), "gene,count\nTP53,7\n");
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        expect((await handle.getResult()).status).toBe("completed");
        const seedOf = (stepId: string): string => JSON.stringify(current.scripts.get(stepId)?.calls[0]?.prompt);
        expect(seedOf("S2")).toContain(`\`${missing.path}\` (S1): ${missing.error}`);
        expect(seedOf("S1")).not.toContain("not stored");

        // A retry reuses S1, thus the list comes from the row of the first run.
        const retry = await prepareRun("run-not-stored-retry", { scripts: { S1: completesStep(), S2: completesStep() }, dependsOn: { S2: ["S1"] } });
        const analysisId = current.analysisId;
        cases.set(retry.runId, { ...retry.current, analysisId });
        const again = await DBOS.startWorkflow(parent, { workflowID: retry.runId })({ analysisId, planId, reusedStepRunById: { S1: runId } });

        expect((await again.getResult()).status).toBe("completed");
        expect(retry.current.childStarts).toEqual(["S2"]);
        expect(JSON.stringify(retry.current.scripts.get("S2")?.calls[0]?.prompt)).toContain(`\`${missing.path}\` (S1): ${missing.error}`);
        const taken = unwrapOrThrow(await takeItems(rig.pool, runAgentThreadIdOf(retry.runId), { turnId: "turn-1", step: "opening" }));
        const ended = renderItems(kinds, taken).find((item) => item.text.includes("No step of the run runs now"));
        expect(ended?.text).toContain(`The platform did not store these outputs of the reused steps:\n- ${missing.path}: ${missing.error}`);
    }, 60_000);

    it("the text budget_exceeded in a failed request with the status 400 does not pause: the step fails", async () => {
        const { runId, planId, current } = await prepareRun("run-pause-text", {
            scripts: { S1: [failedRequest(400, "billing gateway: budget_exceeded for VK vk_test")] },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        const result = await handle.getResult();

        expect(result.status).toBe("failed");
        expect(result.failedSteps).toEqual(["S1"]);
        expect((await DBOS.getWorkflowStatus(runId))?.status).toBe("SUCCESS");
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("failed");
        expect(current.ends).toEqual(["close:error", "revoke:workflow-failed"]);
        expect(await analysisStatus(current.analysisId)).toBe("active");
    }, 60_000);
});

describe("a direct retry", () => {
    it("opens one charge for one attempt, also when the request arrives again", async () => {
        const chargeOpens: string[] = [];
        const {
            runId: sourceRunId,
            planId,
            current,
        } = await prepareRun("direct-retry", {
            scripts: { S1: completesStep() },
            runCharge: {
                open: ({ runId }) => {
                    chargeOpens.push(runId);
                    return okAsync(undefined);
                },
                close: () => okAsync(undefined),
            },
        });
        (await updateRunStatus(rig.pool, sourceRunId, "failed"))._unsafeUnwrap();

        const deps = {
            pool: rig.pool,
            runLauncher: createDbosRunLauncher({ pool: rig.pool }),
            runAuthorizer: createLocalRunAuthorizer(),
            executeAnalysisWorkflow: parent,
            runModels: TEST_RUN_MODELS,
            services: testCatalogServices(createInMemoryCatalog()),
            endDeadRun: noDeadRun,
        };
        const session = sessionOf(current.analysisId);
        const runId = crypto.randomUUID();
        cases.set(runId, current);
        const input: RetryRunInput = {
            attemptId: runId,
            analysisId: current.analysisId,
            projectId: "p1",
            runId: sourceRunId,
            identity: session.identity,
            auth: session.auth,
        };
        const accepted = { runId, retriedFromRunId: sourceRunId, planId };

        const together = await Promise.all([1, 2].map(() => retryRun(deps, input)));
        expect(together.map((outcome) => outcome._unsafeUnwrap())).toEqual([accepted, accepted]);
        const outcome = await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(runId).getResult();
        expect(outcome).toMatchObject({ runId, status: "completed" });
        expect((await retryRun(deps, input))._unsafeUnwrap()).toEqual(accepted);

        expect(chargeOpens).toEqual([runId]);
        const rows = (await queryRunsByAnalysis(rig.pool, current.analysisId))._unsafeUnwrap();
        expect(rows.map((run) => run.runId)).toEqual([runId, sourceRunId]);
    });
});
