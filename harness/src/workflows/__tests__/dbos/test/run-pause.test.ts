import type { RunProvenanceEvent } from "../../../../provenance/seam.js";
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

import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { APICallError } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";

import { executionLeft } from "../../../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { createCapturingLogger, silentLogger, type CapturingLogger } from "../../../../__tests__/setup/logger.js";
import { asKept, keepingRecorder, keptFacts } from "../../../../__tests__/setup/prov-facts.js";
import { SHORT_WAIT_TIMES } from "../../../../__tests__/setup/wait-times.js";
import { reportAtStepsEnd } from "../../../../__tests__/setup/run-agent.js";
import { noDeadRun, recordingRunLauncher } from "../../../../__tests__/setup/run-launcher.js";
import { makeFakeWorkspaceFs } from "../../../../agents/sandbox/__fixtures__/deps.js";
import { createLocalRunAuthorizer } from "../../../../auth/local-run-authorizer.js";
import { createWork } from "../../../../app/work.js";
import { retryRun, type RetryRunDeps, type RetryRunInput } from "../../../../app/retry-run.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import type { AgentSession, AuthContext, RunSession } from "../../../../auth/types.js";
import type { RunChargeOutcome } from "../../../../billing/run-charge.js";
import { createInMemoryCatalog, testCatalogServices, testRunSetup, TEST_RUN_MODELS } from "../../../../catalog/memory.js";
import { CredentialRefused, HostOutage } from "../../../../catalog/sign-in.js";
import type { QueryConfig } from "pg";
import { createNoopArtifactRegistry } from "../../../../execution/noop-artifact-registry.js";
import type { ArtifactRegistry } from "../../../../execution/artifact-registry.js";
import { createAgentInstances, type AgentInstances } from "../../../../agents/instances.js";
import { createThreadWatches, readThread, type ThreadEvent } from "../../../../app/thread-stream.js";
import type { RunAuthorizer } from "../../../../execution/run-authorizer.js";
import { createRunCanceler, type RunCancelerDeps } from "../../../../execution/run-canceler.js";
import { runEndFacts } from "../../../../execution/run-facts.js";
import { createDbosRunLauncher } from "../../../../execution/dbos-run-launcher.js";
import { createDbosWorkflowPurger } from "../../../../execution/dbos-workflow-purger.js";
import { cancelStepsOf, RUN_AGENT_OUTCOME_TOPIC } from "../../../../agents/run-agent-turn.js";
import { defaultKindRegistry, renderItems } from "../../../../inbox/kinds.js";
import { takeItems } from "../../../../inbox/items.js";
import { withTransaction, type Connectable } from "../../../../lib/db-result.js";
import type { ProvFactKeeper } from "../../../../provenance/recorder.js";
import type { Querier } from "../../../../state/db.js";
import type { FsError } from "../../../../lib/fs-result.js";
import type { GateFailure } from "../../../../lib/hooks.js";
import { presentAt } from "../../../../lib/present.js";
import { errorMessageOf } from "../../../../lib/thrown.js";
import { unwrapOrThrow } from "../../../../lib/result.js";
import { createThreadStore } from "../../../../memory/thread-store.js";
import { runEndIdOf, type RunLauncher } from "../../../../execution/run-launcher.js";
import { registerEndRetriedRun } from "../../../../execution/end-retried-run.js";
import { subscribeThread } from "../../../../state/run-subscriptions.js";
import { insertRunAgent, runAgentThreadIdOf, stepThreadIdOf } from "../../../../state/agent-instances.js";
import { createPostgresMemory } from "../../../../memory/postgres-memory.js";
import { unusedChatProvider } from "../../../../providers/__fixtures__/chat-provider.js";
import type { SandboxClient } from "../../../../sandbox/client.js";
import { fakeLeases, leaseOverClient } from "../../../../sandbox/__fixtures__/leases.js";
import type { SandboxRef } from "../../../../sandbox/types.js";
import type { AnalysisStep } from "../../../../schemas/workflow-state.js";
import {
    countStepsKeptByRetry,
    insertRun,
    queryFilesNotStored,
    queryRun,
    queryRunsByAnalysis,
    queryStepsByRun,
    updateRunStatus,
    upsertAnalysis,
    upsertPlan,
} from "../../../../state/index.js";
import { launchPlanRun } from "../../../../tools/execute-analysis.js";
import { queryAnalysisTimeline, type TimelineEvent } from "../../../../state/timeline.js";
import { queryPausesOfWork, type PauseRecord } from "../../../../state/paused-work.js";
import { reply, scriptedModel, text, type ScriptedFailure, type ScriptStep } from "../../../../testing.js";
import {
    RUN_BODY_FAILED,
    runExecuteAnalysisBody,
    type ExecuteAnalysisDeps,
    type ExecuteAnalysisInput,
    type ExecuteAnalysisResult,
} from "../../../execute-analysis.js";
import { runSandboxStepBody, type SandboxStepDeps, type SandboxStepInput, type SandboxStepResult } from "../../../sandbox-step.js";
import { createReadAccess, type ReadAccess } from "../../../../workspace/read-access.js";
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
// calls through; `setupDbosForTests` launches it again.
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
    /** The events that the body of the run gave to the host. */
    readonly events: RunProvenanceEvent[];
    readonly scripts: ReadonlyMap<string, ReturnType<typeof scriptedModel>>;
    readonly sandboxClient: SandboxClient;
    readonly artifactRegistry: ArtifactRegistry;
    readonly runCharge: ExecuteAnalysisDeps["runCharge"];
    /** The agent instances of the steps. Absent: a step claims no thread. */
    readonly instances?: AgentInstances;
    /** The mandate of the run, for a host that refuses each catalog of the run while it is suspended, and counts the refusals. Absent: the host refuses none. */
    readonly mandate?: { suspended: boolean; refusals: number };
    /** The host that signs each act with the mandate of its session. Absent: the host accepts each act. */
    readonly host?: SigningHost;
    /** Which body gets a refusal of its project view while the mandate is suspended. Absent: none. */
    readonly refusedView?: "run" | "step";
    /** The service of the host that does not answer while `down`, and the reads that failed. Absent: each one answers. */
    readonly outage?: { readonly of: "catalog" | "run-view" | "step-view" | "storage"; down: boolean; failures: number; readonly error?: FsError };
    /** The steps that a step waits for. Absent: none. */
    readonly dependsOn?: Readonly<Record<string, readonly string[]>>;
    /** A step whose workflow waits for the promise before its body, and `body` for the body of the run. Absent: none. */
    readonly holds?: Readonly<Record<string, Promise<unknown>>>;
    /** The delays of the timer of an outage in a step. Absent: the default. */
    readonly retryDelaysMs?: readonly number[];
    /** Runs before a step records its end, thus a test can stop a process there. Absent: nothing. */
    readonly beforeEnd?: () => Promise<void>;
    /** Runs before each engine cancel of the canceler of the run, thus a test can stop a process there. Absent: nothing. */
    readonly beforeEngineCancel?: () => Promise<void>;
    /** The ids of the steps whose child workflow started, in start order. */
    readonly childStarts: string[];
    readonly logs: CapturingLogger;
    /** The ids of the steps whose body ended, one for each execution. */
    readonly childEnds: string[];
    /** The body of the run started. The engine takes a run from a queue, thus the body starts some time after the launch. */
    bodyStarted: boolean;
    /** The body of the run ended. */
    bodyEnded: boolean;
    /** The charge closes and the revokes, in order. */
    readonly ends: string[];
    /** Keeps the facts of the run for the provenance log. Absent: the host has no log. */
    readonly provRecorder?: ProvFactKeeper;
};

/** The credential of a session of {@link SigningHost}: a run has a mandate, and a person has none. */
const HostAuthSchema = z.object({ mandateId: z.string().optional() });

/** A host that accepts an act only when its session can sign it: a person always can, and a run while its mandate is `usable`. */
type SigningHost = {
    readonly mandates: Map<string, "usable" | "suspended" | "ended">;
    /** The ids of the runs whose charge is open. */
    readonly openCharges: Set<string>;
    readonly runAuthorizer: RunAuthorizer;
    readonly runCharge: ExecuteAnalysisDeps["runCharge"];
};

const hostAuth = (mandateId: string): AuthContext => Object.assign(makeLocalAuth(), { mandateId });

const mandateIdOf = (runId: string): string => `mandate-${runId}`;

function signingHost(): SigningHost {
    const mandates: SigningHost["mandates"] = new Map();
    const openCharges = new Set<string>();
    const REFUSED = { reason: "the session signs nothing", suspend: false } as const;
    const signs = (auth: AuthContext): boolean => {
        const { mandateId } = HostAuthSchema.parse(auth);
        return mandateId === undefined || mandates.get(mandateId) === "usable";
    };
    const set = (mandateId: string, state: "usable" | "suspended" | "ended") => {
        mandates.set(mandateId, state);
        return okAsync(undefined);
    };
    return {
        mandates,
        openCharges,
        runAuthorizer: {
            authorize: ({ scope, provenance, frame }) => {
                const mandateId = mandateIdOf(frame.runId);
                mandates.set(mandateId, "usable");
                return okAsync({
                    mandateId,
                    runSession: { identity: { user: "u-2", org: "org-1" }, scope, provenance, runFrame: frame, auth: hostAuth(mandateId) },
                });
            },
            revoke: ({ auth, runFrame }) => (signs(auth) ? set(mandateIdOf(runFrame.runId), "ended") : errAsync(REFUSED)),
            revokeByMandateId: ({ mandateId, auth }) => (signs(auth) ? set(mandateId, "ended") : errAsync(REFUSED)),
            suspend: ({ runFrame }) =>
                mandates.get(mandateIdOf(runFrame.runId)) === "ended" ? okAsync(undefined) : set(mandateIdOf(runFrame.runId), "suspended"),
            renew: ({ runFrame }) => (mandates.get(mandateIdOf(runFrame.runId)) === "ended" ? errAsync(REFUSED) : set(mandateIdOf(runFrame.runId), "usable")),
        },
        runCharge: {
            open: ({ runId }) => {
                openCharges.add(runId);
                return okAsync(undefined);
            },
            close: ({ runId, session }) => {
                if (!signs(session.auth)) return errAsync(REFUSED);
                openCharges.delete(runId);
                return okAsync(undefined);
            },
        },
    };
}

const cases = new Map<string, RunCase>();
/** DBOS tries a step of the dispatch this many times. A wait in place outlasts them. */
const DISPATCH_ATTEMPTS = 3;
/** What a body logs one time when it starts to wait for a new credential. */
const RENEWAL_WAIT = "waits for the renewal of its credential";
/** The looks that a wait for a new credential must outlast. */
const RENEWAL_LOOKS = 20;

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
function outageOf({ outage }: RunCase, service: "catalog" | "run-view" | "step-view" | "storage"): boolean {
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

/** The pool of the rig, with a stop before the write that ends a step. */
function poolOf({ beforeEnd }: RunCase): Querier & Connectable {
    if (beforeEnd === undefined) return rig.pool;
    return {
        connect: () => rig.pool.connect(),
        query: async (config: string | QueryConfig, values?: unknown[]) => {
            const { text, values: bound = values } = typeof config === "string" ? { text: config } : config;
            if (text.includes("UPDATE cortex_step_executions") && bound?.some((value) => value === "completed" || value === "failed") === true)
                await beforeEnd();
            return typeof config === "string" ? rig.pool.query(config, values) : rig.pool.query(config);
        },
    };
}

function stepDeps(current: RunCase, stepId: string): SandboxStepDeps {
    const script = current.scripts.get(stepId);
    if (script === undefined) throw new Error(`no script for the step ${stepId}`);
    const services = testCatalogServices(createInMemoryCatalog());
    const leases = fakeLeases(leaseOverClient(current.sandboxClient, SANDBOX_REF));
    return {
        pool: poolOf(current),
        runAuthorizer: current.host?.runAuthorizer ?? mandateAuthorizer(current),
        provider: script.provider,
        embedding: { dimensions: 3, embed: (texts: readonly string[]) => okAsync(texts.map(() => [0, 0, 0])) },
        leases,
        artifactRegistry: current.artifactRegistry,
        pauseRetryDelaysMs: current.retryDelaysMs,
        waitTimes: SHORT_WAIT_TIMES,
        logger: current.logs,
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
            await current.holds?.[input.stepId];
            return await runSandboxStepBody(input, stepDeps(current, input.stepId));
        } finally {
            current.childEnds.push(input.stepId);
        }
    },
    { name: "run-pause-sandbox-step" },
);

const kinds = defaultKindRegistry();

const wakeRunAgent = (threadId: string): Promise<void> => reportAtStepsEnd(rig.pool, threadId);

/** The reads of a host whose storage gives the error of the outage while it does not answer. */
function storageReads(current: RunCase): ReadAccess {
    const reads = readAccessOver(workspaceRoot);
    return {
        ...reads,
        firstBytes: async (session, paths, limit, map) => {
            const error = current.outage?.error;
            if (error === undefined || !outageOf(current, "storage")) return await reads.firstBytes(session, paths, limit, map);
            return paths.map(() => ({ kind: "failed", error }));
        },
    };
}

function parentDeps(current: RunCase): ExecuteAnalysisDeps {
    return {
        catalogs: singleCatalog(createInMemoryCatalog()),
        runItems: { kinds, wake: wakeRunAgent },
        pool: rig.pool,
        provenance: { emitRunEvent: (event) => current.events.push(event) },
        provRecorder: current.provRecorder,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: sandboxStep,
        resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
        resolveProjectView: () => viewOf(current, "run"),
        readAccess: storageReads(current),
        memory: createPostgresMemory({ pool: rig.pool }),
        synthesisModel: "test-model",
        runCharge: current.runCharge,
        waitTimes: SHORT_WAIT_TIMES,
        logger: current.logs,
        runAuthorizer: current.host?.runAuthorizer ?? {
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

const wakeTurn = DBOS.registerWorkflow((threadId: string): Promise<string> => Promise.resolve(threadId), { name: "run-pause-wake-turn" });

const wakeTurnIdOf = (threadId: string): string => `wake:${threadId}`;

/** The wake of a chat, which starts a workflow as the wake of the chat turns does. */
async function wakeChat(threadId: string): Promise<void> {
    await DBOS.startWorkflow(wakeTurn, { workflowID: wakeTurnIdOf(threadId) })(threadId);
}

/** A tool call that finds a dead run is a step of the turn of its chat. */
const endsDeadRunInStep = DBOS.registerWorkflow(
    (runId: string, session: AgentSession): Promise<boolean> =>
        DBOS.runStep(() => cancelerOf(caseOf(runId)).endDeadRun(runId, session), { name: "end-dead-run" }),
    { name: "run-pause-end-dead-run" },
);

/** The run canceler of a host, which records the ends of the run in its case. */
function cancelerOf(current: RunCase, over: Partial<RunCancelerDeps> = {}): ReturnType<typeof createRunCanceler> {
    const end = (reason: string) => {
        current.ends.push(`revoke:${reason}`);
        return okAsync(undefined);
    };
    const purger = createDbosWorkflowPurger({ pool: rig.pool });
    return createRunCanceler({
        pool: rig.pool,
        cancelWorkflows: async (ids) => {
            await current.beforeEngineCancel?.();
            unwrapOrThrow(await purger.cancel([...ids]));
        },
        runCharge: current.runCharge,
        runAuthorizer: current.host?.runAuthorizer ?? {
            ...createLocalRunAuthorizer(),
            revoke: ({ identity }, reason) => end(`${reason}:${identity.user}`),
            revokeByMandateId: (_mandate, reason) => end(reason),
        },
        runItems: { kinds, wake: wakeChat },
        provRecorder: current.provRecorder,
        ...over,
    });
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

function runSessionOf(analysisId: string, runId: string): RunSession {
    return {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis", analysisId, projectId: "p1" },
        provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
        runFrame: { runId },
        auth: makeLocalAuth(),
    };
}

const parent = DBOS.registerWorkflow(
    async (
        input: { analysisId: string; planId: string } & Partial<Pick<ExecuteAnalysisInput, "runSession" | "launchedBy" | "endsRunId" | "reusedStepRunById">>,
    ): Promise<ExecuteAnalysisResult> => {
        const runId = DBOS.workflowID;
        if (runId === undefined) throw new Error("the run has no workflow id");
        const current = caseOf(runId);
        current.bodyStarted = true;
        try {
            await current.holds?.body;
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
                    endsRunId: input.endsRunId,
                    reusedStepRunById: input.reusedStepRunById,
                    runSession: input.runSession ?? runSessionOf(input.analysisId, runId),
                    launchedBy: input.launchedBy,
                },
                parentDeps(current),
            );
        } finally {
            current.bodyEnded = true;
        }
    },
    { name: "run-pause-execute-analysis" },
);

registerEndRetriedRun((runId, retryId) => cancelerOf(caseOf(runId)).endRetriedRun(runId, retryId), wakeChat);

beforeAll(async () => {
    rig = await setupDbosForTests("run_pause");
    workspaceRoot = await mkdtemp(join(tmpdir(), "cortex-run-pause-"));
}, 60_000);

afterAll(async () => {
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

function sandboxClientOf(spawn: SandboxClient["createSandbox"]): SandboxClient {
    return {
        createSandbox: spawn,
        exec: () => Promise.reject(new Error("exec: the steps run a tool-less agent")),
        isAlive: () => Promise.resolve({ alive: true }),
        isAliveById: () => Promise.resolve({ alive: true }),
        teardown: () => Promise.resolve(undefined),
        teardownById: () => Promise.resolve(undefined),
        waitUntilGone: () => Promise.resolve(undefined),
        listManagedSandboxes: () => Promise.resolve([]),
        toolchainSource: "store",
        resourceLimits: { maxCpu: 4, maxMemoryGb: 16, maxGpuCount: 0 },
    };
}

const acceptingRegistry = createNoopArtifactRegistry({
    resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
    resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
});

/** Make the analysis, the plan with the title `title`, and the run row, and the case of the run. The run id is the id of the parent workflow. */
async function prepareRun(
    title: string,
    values: Partial<
        Pick<
            RunCase,
            | "sandboxClient"
            | "artifactRegistry"
            | "runCharge"
            | "instances"
            | "mandate"
            | "host"
            | "refusedView"
            | "outage"
            | "dependsOn"
            | "retryDelaysMs"
            | "beforeEnd"
            | "holds"
            | "beforeEngineCancel"
            | "ends"
            | "provRecorder"
        >
    > & {
        readonly scripts: Readonly<Record<string, readonly ScriptStep[]>>;
    },
): Promise<{ runId: string; planId: string; current: RunCase }> {
    const runId = crypto.randomUUID();
    const analysisId = crypto.randomUUID();
    const planId = `pln-${runId.slice(-8)}`;
    const stepIds = Object.keys(values.scripts);
    (await upsertAnalysis(rig.pool, analysisId))._unsafeUnwrap();
    (
        await upsertPlan(rig.pool, {
            planId,
            analysisId,
            plan: {
                title,
                analytical_narrative: "Run the unfinished steps",
                steps: stepIds.map((id) => planStep(id, values.dependsOn?.[id])),
                created_at: "2026-01-01T00:00:00Z",
            },
        })
    )._unsafeUnwrap();
    (await insertRun(rig.pool, { runId, analysisId, planId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    unwrapOrThrow(await withTransaction(rig.pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })));
    const ends = values.ends ?? [];
    const current: RunCase = {
        analysisId,
        stepIds,
        events: [],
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
        host: values.host,
        refusedView: values.refusedView,
        outage: values.outage,
        dependsOn: values.dependsOn,
        holds: values.holds,
        retryDelaysMs: values.retryDelaysMs,
        beforeEnd: values.beforeEnd,
        beforeEngineCancel: values.beforeEngineCancel,
        provRecorder: values.provRecorder,
        childStarts: [],
        logs: createCapturingLogger(),
        childEnds: [],
        bodyStarted: false,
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
        (await upsertAnalysis(rig.pool, analysisId))._unsafeUnwrap();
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
            cause: "other_person",
            userId: "u-1",
            reason: "only the person who started the work resumes it",
        });
        expect((await DBOS.getWorkflowStatus(row.workflowId))?.status).toBe("PENDING");

        await resume(current, runId);
        const result = await handle.getResult();

        expect(result.status).toBe("completed");
        expect([...result.completedSteps].sort()).toEqual(["S1", "S2"]);
        // The wait and the resume stay in one execution of the body. A host tells a recovery by a second start event.
        expect(current.events.filter((event) => event.type === "run_started")).toHaveLength(1);
        // The resumed step sent the failed request again with the same messages, thus it made one request more than its sibling.
        const calls = current.scripts.get("S1")?.calls ?? [];
        expect(calls).toHaveLength((current.scripts.get("S2")?.calls.length ?? 0) + 1);
        expect(calls[1]?.prompt).toEqual(calls[0]?.prompt);
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("completed");
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
        expect(current.ends).toEqual(["close:ok", "revoke:workflow-completed"]);
        expect(await analysisStatus(current.analysisId)).toBe("active");
    }, 60_000);

    it("a step that waited over the upgrade lists the model that nobody recorded, and then the model of its next reply", async () => {
        const { runId, planId, current } = await prepareRun("run-pause-models", {
            scripts: { S1: [{ ...reply([text("one")], "length"), modelId: "" }, failedRequest(402, "Payment Required"), ...completesStep()] },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        await waitForPause(current, runId);
        // The row of a step that started before the column.
        await rig.pool.query("UPDATE cortex_step_executions SET models = NULL WHERE run_id = $1", [runId]);

        await resume(current, runId);

        expect((await handle.getResult()).status).toBe("completed");
        const models = current.events.flatMap((event) => (event.type === "step_completed" ? [event.models] : []));
        expect(models).toEqual([[{ model: null }, { model: "scripted-model" }]]);
    }, 60_000);

    it("a step that fails names the model that answered before the failure", async () => {
        const { runId, planId, current } = await prepareRun("run-failed-models", {
            scripts: { S1: [reply([text("one")], "length"), failedRequest(400, "a bad request")] },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        expect((await handle.getResult()).status).toBe("failed");
        expect(current.events.filter((event) => event.type === "step_completed")).toMatchObject([
            { stepId: "S1", status: "failed", models: [{ model: "scripted-model" }] },
        ]);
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
        const starts = current.events.flatMap((event) => (event.type === "run_started" ? [event.atMs] : []));
        expect(starts.length).toBeGreaterThanOrEqual(2);
        expect(new Set(starts).size).toBe(1);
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
     * end, the body with the refused view waits for the renewal of the credential.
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
        await waitFor("the wait for the renewal", () => Promise.resolve(current.logs.records.some(({ msg }) => msg.includes(RENEWAL_WAIT)) || undefined));
        // A wait that ends too early asks for the view again, thus the count holds only when the wait lasts.
        const { refusals } = mandate;
        await sleep(RENEWAL_LOOKS * SHORT_WAIT_TIMES.inPlacePollMs);
        expect(mandate.refusals).toBe(refusals);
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
            await waitFor("more failed views than the dispatch has attempts", () => Promise.resolve(outage.failures > DISPATCH_ATTEMPTS || undefined));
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
                ...acceptingRegistry,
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
                ...acceptingRegistry,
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
            let ends = 0;
            let registrations = 0;
            let lists = 0;
            const { runId, planId, current } = await prepareRun("run-registered-restart", {
                scripts: { S1: completesStep() },
                beforeEnd: async () => {
                    ends += 1;
                    if (ends > 1) return;
                    released.resolve(undefined);
                    await stopped.promise;
                },
                artifactRegistry: {
                    ...acceptingRegistry,
                    resultsOf: (...args) => {
                        lists += 1;
                        return lists === 1
                            ? acceptingRegistry
                                  .resultsOf(...args)
                                  .map(({ files, notStored }) => ({ files: [...files, { path: "output/gone.csv", size: 1 }], notStored }))
                            : okAsync({ files: [], notStored: [] });
                    },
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

            expect({ outcome, registrations, lists }).toEqual({ outcome: end, registrations: 1, lists: 1 });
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
                ...acceptingRegistry,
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

describe("a storage that does not give a summary", () => {
    const fetchFailed = (cause: Error): FsError => ({ type: "fetch_failed", op: "storage.read", cause });
    const OUTAGE = fetchFailed(new HostOutage("the storage is down"));

    it.each<[string, FsError, Pick<Parameters<typeof prepareRun>[1], "scripts" | "dependsOn">]>([
        ["at the end of its steps, after an outage that the host reports", OUTAGE, { scripts: { S1: completesStep() } }],
        [
            "at the start of a step, after an outage that the host reports",
            OUTAGE,
            { scripts: { S1: completesStep(), S2: completesStep() }, dependsOn: { S2: ["S1"] } },
        ],
        ["after a failed fetch that the host does not explain", fetchFailed(new Error("getaddrinfo ENOTFOUND storage")), { scripts: { S1: completesStep() } }],
    ])(
        "does not end the run that reads it again %s",
        async (_name, error, values) => {
            const outage = { of: "storage" as const, down: true, failures: 0, error };
            const { runId, planId, current } = await prepareRun("storage", { ...values, outage });
            const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

            await waitFor("the fourth read", () => Promise.resolve(outage.failures > 3 || undefined));
            expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("running");

            outage.down = false;
            expect((await handle.getResult()).status).toBe("completed");
            expect((await queryRun(rig.pool, runId))._unsafeUnwrap()).toMatchObject({ status: "completed", error: null });
            expect(current.childStarts).toEqual([...current.stepIds]);
        },
        60_000,
    );

    it("ends the run after three reads that fail for another reason", async () => {
        const error: FsError = { type: "read_failed", op: "hostFiles.list", cause: new Error("a page names a path that is not below its folder") };
        const outage = { of: "storage" as const, down: true, failures: 0, error };
        const { runId, planId, current } = await prepareRun("storage-refused", { scripts: { S1: completesStep() }, outage });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });

        const end: unknown = await handle.getResult().catch((failure: unknown) => failure);
        expect(errorMessageOf(end)).toContain("read_failed");
        expect(outage.failures).toBe(3);
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.error).toBe(RUN_BODY_FAILED);
        expect((await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap()).toEqual([]);
    }, 60_000);
});

describe("the retry of a paused run", () => {
    const SECOND = { user: "u-2", org: "org-1" };

    /** A run of `u-1` whose step `S1` completed and whose step `S2` waits in `paused`, with a thread that follows it. */
    async function pausedRun(
        prefix: string,
        more: {
            readonly scripts?: Readonly<Record<string, readonly ScriptStep[]>>;
            readonly holds?: RunCase["holds"];
            readonly dependsOn?: RunCase["dependsOn"];
            readonly beforeEngineCancel?: RunCase["beforeEngineCancel"];
            /** Runs before each close of the charge. */
            readonly beforeClose?: () => Promise<void>;
            readonly host?: SigningHost;
            readonly provRecorder?: ProvFactKeeper;
        } = {},
    ) {
        const ends: string[] = [];
        const { runId, planId, current } = await prepareRun(prefix, {
            ends,
            provRecorder: more.provRecorder,
            beforeEngineCancel: more.beforeEngineCancel,
            host: more.host,
            runCharge: more.host?.runCharge ?? {
                open: () => okAsync(undefined),
                close: ({ outcome }) =>
                    ResultAsync.fromSafePromise(more.beforeClose?.() ?? Promise.resolve()).map(() => {
                        ends.push(`close:${outcome.kind}`);
                    }),
            },
            scripts: { S1: completesStep(), S2: [failedRequest(402, "Payment Required"), ...completesStep()], ...more.scripts },
            holds: more.holds,
            dependsOn: more.dependsOn,
        });
        const { analysisId } = current;
        const threadId = `t-${runId}`;
        (await createThreadStore(rig.pool).createThread({ userId: "u-1", threadId, analysisId }))._unsafeUnwrap();
        unwrapOrThrow(await withTransaction(rig.pool, "test.subscribe", (client) => subscribeThread(client, { runId, threadId, mode: "wake" })));
        const mandateId = mandateIdOf(runId);
        await rig.pool.query("UPDATE cortex_runs SET mandate_id = $2, user_id = 'u-1' WHERE run_id = $1", [runId, mandateId]);
        more.host?.mandates.set(mandateId, "usable");
        const runSession = { ...runSessionOf(analysisId, runId), auth: more.host === undefined ? makeLocalAuth() : hostAuth(mandateId) };
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, runSession, launchedBy: "u-1" });
        const pause = await waitForPause(current, runId);
        await waitForStep(runId, "S1", "completed");
        return { runId, planId, current, handle, pause, threadId };
    }

    async function waitForStep(runId: string, stepId: string, status: string): Promise<void> {
        await waitFor(`${stepId} of ${runId} to be ${status}`, async () => {
            const rows = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap();
            return rows.find((step) => step.stepId === stepId)?.status === status || undefined;
        });
    }

    /** The retry of `u-2`. `duringAuthorization` runs while the host authorizes it, and `revoked` counts the authorizations that the launch gave back. */
    function retryOf(
        source: { readonly runId: string; readonly current: RunCase },
        over: {
            readonly holds?: RunCase["holds"];
            readonly duringAuthorization?: () => Promise<void>;
            readonly authorize?: RunAuthorizer["authorize"];
            readonly runLauncher?: RunLauncher;
            readonly provRecorder?: ProvFactKeeper;
        } = {},
    ) {
        const attemptId = crypto.randomUUID();
        const local = source.current.host?.runAuthorizer ?? createLocalRunAuthorizer();
        const { analysisId, stepIds } = source.current;
        const next: RunCase = {
            ...source.current,
            scripts: new Map(stepIds.map((stepId) => [stepId, scriptedModel(completesStep())])),
            runCharge: source.current.host?.runCharge ?? { open: () => okAsync(undefined), close: () => okAsync(undefined) },
            holds: over.holds,
            provRecorder: over.provRecorder,
            beforeEngineCancel: undefined,
            childStarts: [],
            logs: createCapturingLogger(),
            childEnds: [],
            bodyStarted: false,
            bodyEnded: false,
            ends: [],
        };
        cases.set(attemptId, next);
        const revoked: string[] = [];
        const launchDeps: RetryRunDeps = {
            pool: rig.pool,
            runLauncher: over.runLauncher ?? createDbosRunLauncher({ pool: rig.pool }),
            runAuthorizer: {
                ...local,
                authorize:
                    over.authorize ??
                    ((input) => ResultAsync.fromSafePromise(over.duringAuthorization?.() ?? Promise.resolve()).andThen(() => local.authorize(input))),
                revoke: (_session, reason) => {
                    revoked.push(reason);
                    return okAsync(undefined);
                },
            },
            executeAnalysisWorkflow: parent,
            runModels: TEST_RUN_MODELS,
            services: testCatalogServices(createInMemoryCatalog()),
            endDeadRun: noDeadRun,
            provRecorder: over.provRecorder,
        };
        const run = async () =>
            await retryRun(launchDeps, { attemptId, analysisId, projectId: "p1", runId: source.runId, identity: SECOND, auth: makeLocalAuth() });
        return { attemptId, next, revoked, run, launchDeps };
    }

    const stopSession = ({ analysisId }: RunCase) => ({ ...sessionOf(analysisId), provenance: { agentId: "stop", callPath: ["stop"] } });

    const statusOf = async (runId: string): Promise<string | undefined> => (await queryRun(rig.pool, runId))._unsafeUnwrap()?.status;

    /** The run still waits for its own person, and that person completes it. */
    async function expectPausedAndResumable(source: Awaited<ReturnType<typeof pausedRun>>, attemptId: string): Promise<void> {
        expect(await statusOf(source.runId)).toBe("running");
        expect((await queryRun(rig.pool, attemptId))._unsafeUnwrap()).toBeNull();
        await resume(source.current, source.runId);
        expect((await source.handle.getResult()).status).toBe("completed");
        expect(source.current.childStarts).toEqual(["S1", "S2"]);
    }

    it("continues it under the second person from the finished steps, and ends the work of the first run", async () => {
        const source = await pausedRun("retry-paused", { scripts: { S3: completesStep() }, dependsOn: { S3: ["S2"] } });
        const { attemptId, next, run } = retryOf(source);

        expect(await keptStepsOf(source.runId, source.current)).toBe(1);
        expect((await run())._unsafeUnwrap()).toEqual({ runId: attemptId, retriedFromRunId: source.runId, planId: source.planId });
        const surface = createWork({ pool: rig.pool, ...WORK_DEPS });
        expect(await surface.resume(sessionOf(source.current.analysisId), source.runId)).toEqual({ kind: "not_found" });
        const sent = await rig.pool.query("SELECT 1 FROM dbos.notifications WHERE destination_uuid = $1", [source.pause.workflowId]);
        expect(sent.rows).toEqual([]);

        const result = await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult();
        expect(result.status).toBe("completed");
        expect([...result.completedSteps].sort()).toEqual(["S1", "S2", "S3"]);
        expect(next.childStarts).toEqual(["S2", "S3"]);

        expect((await queryPausesOfWork(rig.pool, { analysisId: source.current.analysisId }, source.runId))._unsafeUnwrap()).toEqual([]);
        expect((await queryRun(rig.pool, source.runId))._unsafeUnwrap()).toMatchObject({
            status: "canceled",
            retriedBy: { runId: attemptId, userId: "u-2" },
        });
        await expect(source.handle.getResult()).rejects.toThrow("has been cancelled");
        expect((await DBOS.getWorkflowStatus(source.pause.workflowId))?.status).toBe("CANCELLED");
        const steps = (await queryStepsByRun(rig.pool, source.runId))._unsafeUnwrap();
        expect(Object.fromEntries(steps.map((step) => [step.stepId, step.status]))).toEqual({ S1: "completed", S2: "canceled", S3: "skipped" });
        expect(source.current.ends).toEqual(["close:canceled", "revoke:external_cancel"]);
        expect(await surface.list(source.current.analysisId)).toEqual([]);
        const items = await rig.pool.query("SELECT kind FROM cortex_inbox_items WHERE thread_id = $1", [source.threadId]);
        expect(items.rows).toEqual([{ kind: "run.failed" }]);
    }, 60_000);

    it("ends the steps of the first run and keeps its end with its launch, and a launch whose facts are refused changes nothing (scenarios: The launch ends the paused run, The facts of the paused run are refused)", async () => {
        const held = Promise.withResolvers<null>();
        const recorder = keepingRecorder(rig.pool);
        let launches = 0;
        const refusesFirst: ProvFactKeeper = {
            ...recorder,
            recordIn: (client, facts) =>
                launches++ === 0
                    ? errAsync({ type: "mutation_failed", op: "test.recordIn", cause: new Error("the database refuses") })
                    : recorder.recordIn(client, facts),
        };
        // The end of the first run and the new run wait, thus only the launch changes the rows and the log.
        const wait = async (): Promise<void> => void (await held.promise);
        const source = await pausedRun("retry-paused-facts", { provRecorder: recorder, beforeEngineCancel: wait });
        const { attemptId, next, revoked, run } = retryOf(source, { provRecorder: refusesFirst, holds: { body: held.promise } });
        const { analysisId } = source.current;
        const stateOfSource = async () => ({
            run: await statusOf(source.runId),
            steps: Object.fromEntries((await queryStepsByRun(rig.pool, source.runId))._unsafeUnwrap().map(({ stepId, status }) => [stepId, status])),
            facts: (await keptFacts(rig.pool, analysisId)).map(({ eventId }) => eventId.replace(source.runId, "source")),
        });

        expect((await run())._unsafeUnwrapErr().type).toBe("launch_failed");

        expect(await stateOfSource()).toEqual({ run: "running", steps: { S1: "completed", S2: "running" }, facts: ["run:source/started"] });
        expect(revoked).toEqual(["run-not-started"]);
        expect((await queryRun(rig.pool, attemptId))._unsafeUnwrap()).toBeNull();
        expect(await DBOS.getWorkflowStatus(runEndIdOf(source.runId))).toBeNull();

        expect((await run()).isOk()).toBe(true);

        const ended = await stateOfSource();
        expect(ended).toMatchObject({ run: "canceled", steps: { S1: "completed", S2: "canceled" } });
        // The body kept the start before, with more than the row knows.
        const expected = asKept((await runEndFacts(rig.pool, source.runId, silentLogger))._unsafeUnwrap());
        const kept = await keptFacts(rig.pool, analysisId);
        expect(kept.map(({ eventId }) => eventId)).toEqual(expected.map(({ eventId }) => eventId));
        expect(kept.slice(1)).toEqual(expected.slice(1));
        held.resolve(null);
        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");
        await DBOS.retrieveWorkflow(runEndIdOf(source.runId)).getResult();
        expect(next.childStarts).toEqual(["S2"]);
        expect((await stateOfSource()).facts.filter((id) => id.includes("source"))).toEqual(ended.facts);
    }, 60_000);

    it.each(["the end of the first run gives up", "the wait for that end fails"] as const)(
        "completes when %s (scenario: The end of the paused run gives up)",
        async (cause) => {
            const givesUp = cause === "the end of the first run gives up";
            const source = await pausedRun("retry-paused-no-end", {
                beforeEngineCancel: () => (givesUp ? Promise.reject(new Error("the engine refuses the cancel")) : Promise.resolve()),
            });
            const { attemptId, next, run } = retryOf(source);
            const endId = runEndIdOf(source.runId);
            const [retrieve, runStep] = [DBOS.retrieveWorkflow.bind(DBOS), DBOS.runStep.bind(DBOS)];
            // The waits between the tries of the end are not under test.
            const quick = spyOn(DBOS, "runStep").mockImplementation((act, config) => runStep(act, { ...config, intervalSeconds: 0.01, backoffRate: 1 }));
            const failing = spyOn(DBOS, "retrieveWorkflow").mockImplementation((id) => {
                const handle = retrieve<never>(id);
                return id === endId && !givesUp
                    ? { ...handle, getResult: () => Promise.reject(new Error("canceling statement due to statement timeout")) }
                    : handle;
            });
            try {
                expect((await run()).isOk()).toBe(true);
                expect((await retrieve<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");
                const end = retrieve(endId).getResult();
                if (givesUp) await expect(end).rejects.toThrow("exceeded its maximum of 5 retries");
                else await end;
            } finally {
                quick.mockRestore();
                failing.mockRestore();
            }

            expect(next.childStarts).toEqual(["S2"]);
            const steps = (await queryStepsByRun(rig.pool, source.runId))._unsafeUnwrap();
            expect(Object.fromEntries(steps.map((step) => [step.stepId, step.status]))).toEqual({ S1: "completed", S2: "canceled" });
            await DBOS.cancelWorkflow(source.runId, { cancelChildren: true });
        },
        60_000,
    );

    it("closes the charge and ends the mandate of the first run, whose own mandate is suspended", async () => {
        const host = signingHost();
        const source = await pausedRun("retry-paused-host", { host });
        const mandateId = mandateIdOf(source.runId);
        await waitFor("the suspension of the mandate", () => Promise.resolve(host.mandates.get(mandateId) === "suspended" || undefined));
        expect([...host.openCharges]).toEqual([source.runId]);
        const { attemptId, run } = retryOf(source);

        expect((await run()).isOk()).toBe(true);
        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");

        expect([...host.openCharges]).toEqual([]);
        expect(host.mandates.get(mandateId)).toBe("ended");
    }, 60_000);

    it("closes the charge and ends the mandate of the first run when a person stops the new run during that end", async () => {
        const host = signingHost();
        const entered = Promise.withResolvers<null>();
        const held = Promise.withResolvers<null>();
        const source = await pausedRun("retry-paused-host-stop", {
            host,
            beforeEngineCancel: async () => {
                entered.resolve(null);
                await held.promise;
            },
        });
        const { attemptId, next, run } = retryOf(source);
        expect((await run()).isOk()).toBe(true);
        await entered.promise;

        await cancelerOf(next).cancel(attemptId, stopSession(source.current));
        held.resolve(null);
        await DBOS.retrieveWorkflow(runEndIdOf(source.runId)).getResult();

        expect([...host.openCharges]).toEqual([]);
        expect([source.runId, attemptId].map((runId) => host.mandates.get(mandateIdOf(runId)))).toEqual(["ended", "ended"]);
    }, 60_000);

    it("closes the charge and ends the mandate of the first run when that end completes during the stop of the new run", async () => {
        const host = signingHost();
        const entered = Promise.withResolvers<null>();
        const held = Promise.withResolvers<null>();
        const source = await pausedRun("retry-paused-host-stop-late", {
            host,
            beforeEngineCancel: async () => {
                entered.resolve(null);
                await held.promise;
            },
        });
        const { attemptId, next, run } = retryOf(source);
        expect((await run()).isOk()).toBe(true);
        await entered.promise;

        const endOfFirst = async (): Promise<void> => {
            held.resolve(null);
            await DBOS.retrieveWorkflow(runEndIdOf(source.runId)).getResult();
        };
        const runAuthorizer: RunAuthorizer = {
            ...host.runAuthorizer,
            revokeByMandateId: (ref, reason) =>
                host.runAuthorizer
                    .revokeByMandateId(ref, reason)
                    .andThen(() => ResultAsync.fromSafePromise(ref.mandateId === mandateIdOf(attemptId) ? endOfFirst() : Promise.resolve())),
        };
        await cancelerOf(next, { runAuthorizer }).cancel(attemptId, stopSession(source.current));

        expect([...host.openCharges]).toEqual([]);
        expect(host.mandates.get(mandateIdOf(source.runId))).toBe("ended");
    }, 60_000);

    it("ends the mandate that a resume renewed when a retry wins", async () => {
        const host = signingHost();
        const held = Promise.withResolvers<null>();
        const source = await pausedRun("resume-loses", { host, beforeEngineCancel: async () => void (await held.promise) });
        const { attemptId, run } = retryOf(source);
        const runAuthorizer: RunAuthorizer = {
            ...host.runAuthorizer,
            renew: (runSession, auth) =>
                host.runAuthorizer
                    .renew(runSession, auth)
                    .andThen(() => ResultAsync.fromSafePromise(run()))
                    .map((retried) => expect(retried.isOk()).toBe(true)),
        };

        const surface = createWork({ pool: rig.pool, ...WORK_DEPS, runAuthorizer });
        expect(await surface.resume(sessionOf(source.current.analysisId), source.runId)).toEqual({ kind: "not_found" });

        expect(host.mandates.get(mandateIdOf(source.runId))).toBe("ended");
        held.resolve(null);
        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");
    }, 60_000);

    it("leaves it paused when the host refuses the second person", async () => {
        const source = await pausedRun("retry-paused-refused");
        const { attemptId, run } = retryOf(source, { authorize: () => errAsync({ reason: "no write access", suspend: false }) });

        expect((await run())._unsafeUnwrapErr()).toMatchObject({ type: "not_authorized", reason: "no write access" });

        await expectPausedAndResumable(source, attemptId);
    }, 60_000);

    it("leaves it paused when the start of the new run fails in its transaction", async () => {
        const source = await pausedRun("retry-paused-rollback");
        const { attemptId, revoked, run } = retryOf(source, { runLauncher: recordingRunLauncher(rig.pool, { failsToStart: true }).runLauncher });

        expect((await run())._unsafeUnwrapErr().type).toBe("launch_failed");

        expect(revoked).toEqual(["run-not-started"]);
        await expectPausedAndResumable(source, attemptId);
    }, 60_000);

    it("starts nothing when its person resumes it during the authorization", async () => {
        const source = await pausedRun("retry-paused-resumed");
        const { attemptId, revoked, run } = retryOf(source, { duringAuthorization: () => resume(source.current, source.runId) });

        const refusal = (await run())._unsafeUnwrapErr();

        // The resumed run can also end before the read of its row.
        expect(refusal).toEqual(
            refusal.type === "run_not_failed"
                ? { type: "run_not_failed", runId: source.runId, status: "completed" }
                : { type: "plan_already_running", planId: source.planId, activeRunId: source.runId },
        );
        expect(revoked).toEqual(["run-not-started"]);
        expect((await source.handle.getResult()).status).toBe("completed");
        expect((await queryRun(rig.pool, attemptId))._unsafeUnwrap()).toBeNull();
    }, 60_000);

    it("lets one of a resume and a retry at the same moment win", async () => {
        const source = await pausedRun("retry-paused-race");
        const { attemptId, run } = retryOf(source);
        const surface = createWork({ pool: rig.pool, ...WORK_DEPS });

        const [resumed, retried] = await Promise.all([surface.resume(sessionOf(source.current.analysisId), source.runId), run()]);

        expect(resumed.kind === "resumed").toBe(retried.isErr());
        const winner = retried.isOk() ? attemptId : source.runId;
        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(winner).getResult()).status).toBe("completed");
        expect(await statusOf(source.runId)).toBe(retried.isOk() ? "canceled" : "completed");
    }, 60_000);

    it("starts nothing when a person stops it during the authorization", async () => {
        const source = await pausedRun("retry-paused-stopped");
        const stop = async (): Promise<void> => {
            await cancelerOf(source.current).cancel(source.runId, {
                ...sessionOf(source.current.analysisId),
                provenance: { agentId: "stop", callPath: ["stop"] },
            });
        };
        const { attemptId, run } = retryOf(source, { duringAuthorization: stop });

        expect((await run())._unsafeUnwrapErr()).toEqual({ type: "run_not_failed", runId: source.runId, status: "canceled" });
        expect((await queryRun(rig.pool, attemptId))._unsafeUnwrap()).toBeNull();
    }, 60_000);

    it("reuses a step that completed during the authorization", async () => {
        const gate = Promise.withResolvers<null>();
        const source = await pausedRun("retry-paused-sibling", { scripts: { S3: completesStep() }, holds: { S3: gate.promise } });
        expect(source.current.childEnds).not.toContain("S3");
        const { attemptId, next, run } = retryOf(source, {
            duringAuthorization: async () => {
                gate.resolve(null);
                await waitForStep(source.runId, "S3", "completed");
            },
        });

        expect((await run()).isOk()).toBe(true);

        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");
        expect(next.childStarts).toEqual(["S2"]);
    }, 60_000);

    it("ends the work of the first run when a person stops the new run before its first step", async () => {
        const source = await pausedRun("retry-paused-stop-new");
        const held = Promise.withResolvers<null>();
        const { attemptId, next, run } = retryOf(source, { holds: { body: held.promise } });
        expect((await run()).isOk()).toBe(true);
        const released = new Set<string>();
        const releaseLeasesOf = (ids: readonly string[]): Promise<void> => {
            for (const id of ids) released.add(id);
            return Promise.resolve();
        };

        await waitFor("the start of the new run", () => Promise.resolve(next.bodyStarted || undefined));
        await cancelerOf(next, { releaseLeasesOf }).cancel(attemptId, stopSession(source.current));
        held.resolve(null);

        expect(await statusOf(attemptId)).toBe("canceled");
        await expect(DBOS.retrieveWorkflow(attemptId).getResult()).rejects.toThrow("cancel");
        await executionLeft(attemptId, 15_000);
        await DBOS.retrieveWorkflow(runEndIdOf(source.runId)).getResult();
        await expect(source.handle.getResult()).rejects.toThrow("has been cancelled");
        expect(source.current.ends).toEqual(["close:canceled", "revoke:external_cancel"]);
        expect(next.childStarts).toEqual([]);
        // The launch ended the row of the cut step, and its child can still hold a machine.
        expect(released).toEqual(new Set([attemptId, source.runId, source.pause.workflowId]));
        const steps = (await queryStepsByRun(rig.pool, source.runId))._unsafeUnwrap();
        expect(steps.find(({ stepId }) => stepId === "S2")).toMatchObject({ status: "canceled", error: "external_cancel" });
    }, 60_000);

    /** The revokes that the canceler of the run did. */
    const revokesOf = ({ ends }: RunCase): string[] => ends.filter((end) => end === "revoke:external_cancel");

    it("ends the work of the first run one time when a person stops the new run at the same moment", async () => {
        const entered = Promise.withResolvers<null>();
        const held = Promise.withResolvers<null>();
        const source = await pausedRun("retry-paused-stop-same", {
            beforeEngineCancel: async () => {
                entered.resolve(null);
                await held.promise;
            },
        });
        const { attemptId, next, run } = retryOf(source);
        expect((await run()).isOk()).toBe(true);
        await entered.promise;

        await cancelerOf(next).cancel(attemptId, stopSession(source.current));
        held.resolve(null);
        await DBOS.retrieveWorkflow(runEndIdOf(source.runId)).getResult();

        expect(revokesOf(source.current)).toHaveLength(1);
        expect(source.current.ends.filter((end) => end === "close:canceled")).toHaveLength(1);
    }, 60_000);

    it("does the end of a run no second time for a run that a person stopped before its retry", async () => {
        const source = await pausedRun("retry-stopped");
        await cancelerOf(source.current).cancel(source.runId, stopSession(source.current));
        const ends = [...source.current.ends];
        const { attemptId, run } = retryOf(source);
        expect((await run()).isOk()).toBe(true);
        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");

        expect(await DBOS.getWorkflowStatus(runEndIdOf(source.runId))).toBeNull();
        expect(source.current.ends).toEqual(ends);
    }, 60_000);

    for (const at of ["beforeEngineCancel", "beforeClose"] as const) {
        it(`completes the end of the first run after a crash ${at === "beforeClose" ? "in the middle" : "at the start"} of it, also when a person stopped the new run`, async () => {
            const entered = Promise.withResolvers<null>();
            let entries = 0;
            // The first process never goes on, as after a kill.
            const crash = async (): Promise<void> => {
                entries += 1;
                if (entries > 1) return;
                entered.resolve(null);
                await new Promise(() => {});
            };
            const source = await pausedRun("retry-paused-crash", { [at]: crash });
            const { attemptId, next, run } = retryOf(source);
            expect((await run()).isOk()).toBe(true);
            await entered.promise;
            await cancelerOf(next).cancel(attemptId, stopSession(source.current));

            await DBOS.resumeWorkflow(runEndIdOf(source.runId));
            await DBOS.retrieveWorkflow(runEndIdOf(source.runId)).getResult();

            expect(revokesOf(source.current)).toHaveLength(1);
            expect(source.current.ends.filter((end) => end === "close:canceled")).toHaveLength(1);
            await expect(source.handle.getResult()).rejects.toThrow("has been cancelled");
        }, 60_000);
    }

    it("leaves the last work of a source run that ended by itself when a person stops its retry", async () => {
        const source = await pausedRun("retry-failed-stop-new");
        // The row is terminal, and the workflow still works, as between the status write of a body and its end.
        (await updateRunStatus(rig.pool, source.runId, "failed"))._unsafeUnwrap();
        const held = Promise.withResolvers<null>();
        const { attemptId, next, run } = retryOf(source, { holds: { body: held.promise } });
        expect((await run()).isOk()).toBe(true);
        await waitFor("the start of the new run", () => Promise.resolve(next.bodyStarted || undefined));

        await cancelerOf(next).cancel(attemptId, stopSession(source.current));
        held.resolve(null);
        await expect(DBOS.retrieveWorkflow(attemptId).getResult()).rejects.toThrow("cancel");
        await executionLeft(attemptId, 15_000);

        expect(await DBOS.getWorkflowStatus(runEndIdOf(source.runId))).toBeNull();
        expect((await DBOS.getWorkflowStatus(source.runId))?.status).toBe("PENDING");
        expect([...revokesOf(source.current), ...revokesOf(next)]).toEqual([]);
        expect(await statusOf(source.runId)).toBe("failed");
        await DBOS.cancelWorkflow(source.runId, { cancelChildren: true });
    }, 60_000);

    it("closes the charge and ends the mandate of a run that DBOS gave up during its pause, when a person launches the plan again", async () => {
        const host = signingHost();
        const source = await pausedRun("dead-paused-host", { host });
        const mandateId = mandateIdOf(source.runId);
        await waitFor("the suspension of the mandate", () => Promise.resolve(host.mandates.get(mandateId) === "suspended" || undefined));
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' WHERE workflow_uuid = $1", [source.runId]);
        const { attemptId, launchDeps } = retryOf(source);
        const closedUnder: AgentSession[] = [];
        const runCharge: SigningHost["runCharge"] = {
            ...host.runCharge,
            close: (args) => {
                closedUnder.push(args.session);
                return host.runCharge.close(args);
            },
        };
        const { endDeadRun } = cancelerOf(source.current, { runCharge });

        // The frame of the caller names a different run.
        const session = { ...stopSession(source.current), identity: SECOND, runFrame: { runId: "another-run" } };
        const launched = await launchPlanRun({ ...launchDeps, endDeadRun }, { session, planId: source.planId, runId: attemptId });

        expect(closedUnder.map(({ identity, runFrame }) => ({ user: identity.user, runFrame }))).toEqual([{ user: "u-2", runFrame: undefined }]);

        expect(launched._unsafeUnwrap()).toEqual({ runId: attemptId, started: true });
        expect(await statusOf(source.runId)).toBe("failed");
        expect(host.openCharges.has(source.runId)).toBe(false);
        expect(host.mandates.get(mandateId)).toBe("ended");
        expect((await DBOS.getWorkflowStatus(source.pause.workflowId))?.status).toBe("CANCELLED");
        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");
    }, 60_000);

    it("leaves a dead run running when the host refuses the session of the launch, thus a later launch ends it", async () => {
        const host = signingHost();
        const source = await pausedRun("dead-paused-refused", { host });
        await waitFor("the suspension of the mandate", () => Promise.resolve(host.mandates.get(mandateIdOf(source.runId)) === "suspended" || undefined));
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' WHERE workflow_uuid = $1", [source.runId]);
        const { attemptId, launchDeps } = retryOf(source);
        const deps = { ...launchDeps, endDeadRun: cancelerOf(source.current).endDeadRun };
        const session = { ...stopSession(source.current), identity: SECOND };

        const refused = await launchPlanRun(deps, { session: { ...session, auth: hostAuth("mandate-that-ended") }, planId: source.planId, runId: attemptId });

        expect(refused._unsafeUnwrap()).toEqual({ runId: source.runId, started: false });
        expect(await statusOf(source.runId)).toBe("running");
        expect([...host.openCharges]).toEqual([source.runId]);

        const launched = await launchPlanRun(deps, { session, planId: source.planId, runId: attemptId });
        expect(launched._unsafeUnwrap()).toEqual({ runId: attemptId, started: true });
        expect(await statusOf(source.runId)).toBe("failed");
        expect(host.openCharges.has(source.runId)).toBe(false);
        expect(host.mandates.get(mandateIdOf(source.runId))).toBe("ended");
        await DBOS.retrieveWorkflow(attemptId).getResult();
    }, 60_000);

    /** The failure of the run agent of `runId`: its outcome is marked before the end of the steps, and it reaches the body of the run. */
    async function failRunAgent(runId: string): Promise<void> {
        await rig.pool.query("UPDATE cortex_analysis_threads SET run_outcome = 'failed' WHERE thread_id = $1", [runAgentThreadIdOf(runId)]);
        await DBOS.send(runId, { status: "failed", reason: "the model is gone", findings: [], text: "" }, RUN_AGENT_OUTCOME_TOPIC, `failed:${runId}`);
    }

    /** The count of the steps that a retry keeps, as a host reads it. */
    async function keptStepsOf(runId: string, { analysisId }: RunCase): Promise<number | undefined> {
        return (await countStepsKeptByRetry(rig.pool, analysisId, [runId]))._unsafeUnwrap().get(runId);
    }

    /** The retry of a failed run whose step `S1` completed runs `S2` only, and reads `S1` from the first run. */
    async function expectOnlyS2Runs({ attemptId, next, run }: ReturnType<typeof retryOf>, sourceRunId: string): Promise<void> {
        expect(await keptStepsOf(sourceRunId, next)).toBe(1);
        expect((await run())._unsafeUnwrap()).toMatchObject({ runId: attemptId, retriedFromRunId: sourceRunId });
        const result = await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult();
        expect(result.status).toBe("completed");
        expect([...result.completedSteps].sort()).toEqual(["S1", "S2"]);
        expect(next.childStarts).toEqual(["S2"]);
        const steps = (await queryStepsByRun(rig.pool, attemptId))._unsafeUnwrap();
        expect(Object.fromEntries(steps.map((step) => [step.stepId, step.reusedFromRunId]))).toEqual({ S1: sourceRunId, S2: null });
    }

    it("keeps the completed step of a run that failed because its run agent failed", async () => {
        const source = await pausedRun("retry-failed-agent");
        await failRunAgent(source.runId);
        await cancelStepsOf(source.runId);
        await expect(source.handle.getResult()).rejects.toThrow("The run agent failed");
        expect(await statusOf(source.runId)).toBe("failed");

        await expectOnlyS2Runs(retryOf(source), source.runId);
    }, 60_000);

    it("keeps the completed step of a run that a launch ended because DBOS gave it up", async () => {
        const source = await pausedRun("retry-failed-dead");
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' WHERE workflow_uuid = $1", [source.runId]);
        expect(await cancelerOf(source.current).endDeadRun(source.runId, stopSession(source.current))).toBe(true);
        expect(await statusOf(source.runId)).toBe("failed");

        await expectOnlyS2Runs(retryOf(source), source.runId);
    }, 60_000);

    it("starts no step again when each step of the failed run completed, and wakes the run agent with the finished steps", async () => {
        const gate = Promise.withResolvers<null>();
        const { runId, planId, current } = await prepareRun("retry-failed-all", {
            scripts: { S1: completesStep(), S2: completesStep() },
            holds: { S2: gate.promise },
        });
        const handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId: current.analysisId, planId });
        await failRunAgent(runId);
        gate.resolve(null);
        await expect(handle.getResult()).rejects.toThrow("The run agent failed");
        expect(await statusOf(runId)).toBe("failed");

        const { attemptId, next, run } = retryOf({ runId, current });
        expect(await keptStepsOf(runId, current)).toBe(2);
        expect((await run()).isOk()).toBe(true);
        expect((await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult()).status).toBe("completed");
        expect(next.childStarts).toEqual([]);
        const { rows } = await rig.pool.query("SELECT payload FROM cortex_inbox_items WHERE item_id = $1", [`run.steps.ended:${attemptId}`]);
        expect(rows).toMatchObject([{ payload: { completed: ["S1", "S2"], failed: [] } }]);
    }, 60_000);

    /** The wake turn of the chat ran, and it is no child of the work that ended the run. */
    async function expectChatWoke(threadId: string): Promise<void> {
        const woke = await waitFor(`the wake of ${threadId}`, async () => (await DBOS.getWorkflowStatus(wakeTurnIdOf(threadId))) ?? undefined, 10_000);
        expect(woke.parentWorkflowID).toBeUndefined();
        expect(await DBOS.retrieveWorkflow<string>(wakeTurnIdOf(threadId)).getResult()).toBe(threadId);
    }

    it("wakes the chat of a paused run that another person retries", async () => {
        const source = await pausedRun("wake-retried");
        const { attemptId, run } = retryOf(source);
        expect((await run()).isOk()).toBe(true);

        await expectChatWoke(source.threadId);
        // The step gives the chat and does not wake it: the body does, after the step.
        const { rows } = await rig.pool.query<{ output: string }>(
            "SELECT output FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = 'end-retried-run'",
            [runEndIdOf(source.runId)],
        );
        expect(rows[0]?.output).toContain(source.threadId);
        await DBOS.retrieveWorkflow(attemptId).getResult();
    }, 60_000);

    it("wakes the chat of a run that a person stops", async () => {
        const source = await pausedRun("wake-stopped");
        await cancelerOf(source.current).cancel(source.runId, stopSession(source.current));

        await expectChatWoke(source.threadId);
    }, 60_000);

    it("wakes the chat of a dead run that a step of another workflow ends", async () => {
        const source = await pausedRun("wake-dead");
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' WHERE workflow_uuid = $1", [source.runId]);
        const ended = await DBOS.startWorkflow(endsDeadRunInStep)(source.runId, stopSession(source.current));
        expect(await ended.getResult()).toBe(true);

        await expectChatWoke(source.threadId);
    }, 60_000);

    it("ends no dead run of a different analysis than the session", async () => {
        const source = await pausedRun("dead-other-analysis");
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' WHERE workflow_uuid = $1", [source.runId]);

        const session = { ...sessionOf("a-different-analysis"), provenance: { agentId: "launch", callPath: ["launch"] } };
        expect(await cancelerOf(source.current).endDeadRun(source.runId, session)).toBe(false);

        expect(await statusOf(source.runId)).toBe("running");
        expect(source.current.ends).toEqual([]);
        expect((await DBOS.getWorkflowStatus(source.pause.workflowId))?.status).toBe("PENDING");
        await cancelerOf(source.current).cancel(source.runId, stopSession(source.current));
    }, 60_000);

    it("ends no work of a run whose row did not end", async () => {
        const source = await pausedRun("retry-end-only");
        await expect(cancelerOf(source.current).endRetriedRun(source.runId, source.runId)).rejects.toThrow("did not end");
        expect(await statusOf(source.runId)).toBe("running");
        expect(source.current.ends).toEqual([]);
        expect((await DBOS.getWorkflowStatus(source.runId))?.status).toBe("PENDING");
        await DBOS.cancelWorkflow(source.runId, { cancelChildren: true });
    }, 60_000);

    it("closes the charge that the host refused to the end of the first run when a person stops the new run, and tells of a refusal", async () => {
        const host = signingHost();
        const source = await pausedRun("retry-end-refused-stop", { host });
        const body = Promise.withResolvers<null>();
        const { attemptId, next, run } = retryOf(source, { holds: { body: body.promise } });
        expect((await run()).isOk()).toBe(true);
        await DBOS.retrieveWorkflow(runEndIdOf(source.runId)).getResult();
        // The state after an end whose close the host refused.
        host.openCharges.add(source.runId);
        const runCharge: SigningHost["runCharge"] = {
            ...host.runCharge,
            close: (args) => (args.runId === source.runId ? errAsync({ reason: "the host refuses" }) : host.runCharge.close(args)),
        };

        const refused = await cancelerOf(next, { runCharge }).cancel(attemptId, stopSession(source.current));
        expect(refused.converged).toMatchObject({ charge: false, mandate: true });
        expect([...host.openCharges]).toEqual([source.runId]);

        await cancelerOf(next).cancel(attemptId, stopSession(source.current));
        expect([...host.openCharges]).toEqual([]);
        body.resolve(null);
    }, 60_000);

    it("names in the log what a host refused to end", async () => {
        const source = await pausedRun("retry-end-refused");
        const { attemptId, run } = retryOf(source);
        expect((await run()).isOk()).toBe(true);
        await DBOS.retrieveWorkflow<ExecuteAnalysisResult>(attemptId).getResult();

        const logger = createCapturingLogger();
        const runAuthorizer = { ...createLocalRunAuthorizer(), revokeByMandateId: () => errAsync({ reason: "the host refuses" }) };
        await cancelerOf(source.current, { logger, runAuthorizer }).endRetriedRun(source.runId, attemptId);

        expect(logger.records.find((record) => record.msg.endsWith("the end of a retried run left work open"))).toMatchObject({
            level: "error",
            fields: { runId: source.runId, charge: true, mandate: false },
        });
    }, 60_000);

    it("starts nothing when its row is deleted during the authorization", async () => {
        const source = await pausedRun("retry-paused-deleted");
        const { attemptId, run } = retryOf(source, {
            duringAuthorization: async () => {
                await rig.pool.query("DELETE FROM cortex_step_executions WHERE run_id = $1", [source.runId]);
                await rig.pool.query("DELETE FROM cortex_runs WHERE run_id = $1", [source.runId]);
            },
        });

        expect((await run())._unsafeUnwrapErr()).toEqual({ type: "run_not_found", runId: source.runId });
        expect((await queryRun(rig.pool, attemptId))._unsafeUnwrap()).toBeNull();
        expect(await Promise.all([attemptId, runEndIdOf(source.runId)].map((id) => DBOS.getWorkflowStatus(id)))).toEqual([null, null]);
        await DBOS.cancelWorkflow(source.runId, { cancelChildren: true });
    }, 60_000);

    it("sends the resume of two waiting steps together or not at all", async () => {
        const source = await pausedRun("resume-two", { scripts: { S3: [failedRequest(402, "Payment Required"), ...completesStep()] } });
        const { analysisId } = source.current;
        const waits = await waitFor("the waits of the two steps", async () => {
            const rows = (await queryPausesOfWork(rig.pool, { analysisId }, source.runId))._unsafeUnwrap();
            return rows.filter((row) => row.state === "paused").length === 2 ? rows.map((row) => row.workflowId) : undefined;
        });
        const surface = createWork({ pool: rig.pool, ...WORK_DEPS });

        await rig.pool.query(`CREATE FUNCTION dbos.refuse_second_resume() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN RAISE EXCEPTION 'the second message is refused'; END $$`);
        try {
            await rig.pool.query(`CREATE TRIGGER refuse_second_resume BEFORE INSERT ON dbos.notifications
                FOR EACH ROW WHEN (NEW.destination_uuid = '${presentAt(waits, 1)}') EXECUTE FUNCTION dbos.refuse_second_resume()`);
            await expect(surface.resume(sessionOf(analysisId), source.runId)).rejects.toThrow();
        } finally {
            await rig.pool.query("DROP FUNCTION dbos.refuse_second_resume() CASCADE");
        }
        expect((await rig.pool.query("SELECT 1 FROM dbos.notifications WHERE destination_uuid = ANY($1)", [waits])).rows).toEqual([]);

        expect(await surface.resume(sessionOf(analysisId), source.runId)).toEqual({ kind: "resumed", workflows: 2 });
        expect((await source.handle.getResult()).status).toBe("completed");
    }, 60_000);

    it("refuses a resume when a step of another person pauses during the renewal, and sends nothing", async () => {
        const source = await pausedRun("resume-other-person");
        const { analysisId } = source.current;
        const suspended: string[] = [];
        const renewing: RunAuthorizer = {
            ...createLocalRunAuthorizer(),
            suspend: ({ runFrame }) => {
                suspended.push(runFrame.runId);
                return okAsync(undefined);
            },
            renew: () =>
                ResultAsync.fromSafePromise(rig.pool.query("UPDATE cortex_paused_work SET user_id = 'u-3' WHERE work_id = $1", [source.runId])).map(
                    () => undefined,
                ),
        };

        const surface = createWork({ pool: rig.pool, ...WORK_DEPS, runAuthorizer: renewing });
        expect(await surface.resume(sessionOf(analysisId), source.runId)).toMatchObject({ kind: "refused", cause: "other_person", userId: "u-3" });
        expect(suspended).toEqual([source.runId]);

        const sent = await rig.pool.query("SELECT 1 FROM dbos.notifications WHERE destination_uuid = $1", [source.pause.workflowId]);
        expect(sent.rows).toEqual([]);
        expect((await surface.list(analysisId))[0]?.waiting[0]?.userId).toBe("u-3");
        await cancelerOf(source.current).cancel(source.runId, stopSession(source.current));
    }, 60_000);

    it("refuses a run whose only wait ends on its timer", async () => {
        const { runId, planId, current } = await prepareRun("retry-retrying", {
            scripts: { S1: [failedRequest(503, "Service Unavailable"), ...completesStep()] },
            retryDelaysMs: [600_000],
        });
        await DBOS.startWorkflow(parent, { workflowID: runId })({
            analysisId: current.analysisId,
            planId,
            runSession: runSessionOf(current.analysisId, runId),
        });
        await waitFor("the wait on the timer", async () => {
            const rows = (await queryPausesOfWork(rig.pool, { analysisId: current.analysisId }, runId))._unsafeUnwrap();
            return rows.find((row) => row.state === "retrying");
        });

        expect((await retryOf({ runId, current }).run())._unsafeUnwrapErr()).toEqual({ type: "run_not_failed", runId, status: "running" });

        await cancelerOf(current).cancel(runId, { ...sessionOf(current.analysisId), provenance: { agentId: "stop", callPath: ["stop"] } });
    }, 60_000);
});
