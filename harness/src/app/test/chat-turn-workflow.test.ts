import { randomUUID } from "node:crypto";
/**
 * The chat turn as a DBOS workflow: the open, the stream, the recovery from the checkpoints, a recovery with no
 * credential, the claim of a thread, the stop, the approval, and the sub-agents as child workflows.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { fixedTurnAgent } from "../../agents/turn-agent.js";
import { CredentialRefused, HostOutage } from "../../catalog/sign-in.js";
import { APICallError, type LanguageModelV4CallOptions, type LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { err, errAsync, ok, okAsync } from "neverthrow";
import { MockLanguageModelV4 } from "ai/test";
import { Pool } from "pg";
import { createNoopLogger } from "../../lib/console-logger.js";
import { bindSessionEmit } from "../../provenance/seam.js";
import { z } from "zod";

import { executionLeft, recoverAtCrashPoint } from "../../__tests__/setup/dbos-crash.js";
import { noDeadRun } from "../../__tests__/setup/run-launcher.js";
import { SHORT_WAIT_TIMES } from "../../__tests__/setup/wait-times.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { forSubAgent, type AuthContext } from "../../auth/types.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../workspace/project-view.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { LlmUsageRecord, UsageRecorder } from "../../billing/usage-recorder.js";
import type { ChatFrame } from "../../contracts/chat-events.js";
import { applyChatFrame } from "../../contracts/chat-frame.js";
import type { ChatMessage } from "../../contracts/message.js";
import { withTransaction, type Connectable } from "../../lib/db-result.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { insertRun, upsertAnalysis } from "../../state/index.js";
import { recordThreadProject } from "../../state/active-turns.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import type { CompactionRules } from "../../loop/compaction.js";
import { CONTINUE_REQUEST, DISTINCT_CALL_IDS_PATCH, finalText, runLoop } from "../../loop/run-loop.js";
import { compactionMarkerOf, withRequestInputTokens } from "../../memory/ai-sdk-message-storage.js";
import { registerSubAgent } from "../../loop/sub-agent.js";
import { TOOL_RESULT_CAP } from "../../loop/tool-output.js";
import { turnCredentials, type ThreadCredential } from "../../loop/turn-credentials.js";
import type { Querier } from "../../state/db.js";
import { storedMessagesToChat } from "../../memory/conversation-display-replay.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { subscribeThread } from "../../state/run-subscriptions.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { createPostgresMemory } from "../../memory/postgres-memory.js";
import { findQuotedUserTurn } from "../../memory/postgres-store.js";
import { createRememberTool } from "../../tools/memory/remember.js";
import { createAiSdkProvider } from "../../providers/ai-sdk.js";
import type { ResolveRequestHeaders } from "../../providers/request-headers.js";
import type { ChatProvider } from "../../providers/types.js";
import type { ThreadAgentResolver } from "../../runtime/assemble.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptEntry, type ScriptStep } from "../../testing.js";
import { createAskGateway } from "../../tools/approval/gateway.js";
import { defineTool, type Tool, type ToolContext } from "../../tools/define-tool.js";
import { createExecuteAnalysisTool } from "../../tools/execute-analysis.js";
import { createReadToolOutputTool } from "../../tools/read-tool-output.js";
import { createToolOutputStore } from "../../state/tool-outputs.js";
import { queryPausesOfWork } from "../../state/paused-work.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../../workflows/execute-analysis.js";
import { workPause } from "../../workflows/pause.js";
import { registerChatTurns, TURN_START_REFUSED, type ChatTurnEnd, type ChatTurnStart } from "../chat-turn-workflow.js";
import { insertCall, shortIdOf, sweepInterrupted } from "../../background/call-rows.js";
import { createThreadWatches, readThread, type ReadThreadOptions, type ThreadCursor, type ThreadEvent } from "../thread-stream.js";
import { placeholderText } from "../../background/kinds.js";
import { wakeTurnIdOf } from "../../inbox/claim.js";
import { defaultKindRegistry, renderItems } from "../../inbox/kinds.js";
import { putItem, takeItems, type ItemPayload } from "../../inbox/items.js";
import { createSignalListener, sendSignal, type SignalListener } from "../../inbox/signals.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import { setAnalysisProject } from "../../state/outputs.js";
import { AGENT_INSTANCES_PATCH, createAgentInstances, type AgentInstances } from "../../agents/instances.js";
import { runAgentHandleOf } from "../../agents/run-agent.js";
import { plannerCatalogOf } from "../../agents/sandbox-catalog.js";
import { makeFakeWorkspaceFs } from "../../agents/sandbox/__fixtures__/deps.js";
import { createInMemoryCatalog, TEST_RUN_MODELS, testCatalogServices, testCatalogSession } from "../../catalog/memory.js";
import { resolveCatalog } from "../../catalog/resolve.js";
import { ownerOf } from "../../catalog/owner.js";
import type { CatalogOwner } from "../../catalog/types.js";
import { createPlannerRole } from "../../tools/research/generate-plan.js";
import { createAgentTools, type AgentRole } from "../../tools/agents.js";
import { ViewTurnReferenceSchema } from "../../contracts/turn-references.js";
import { formatOpenView, WITHHELD_VIEW } from "../turn-references.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { createCallLock } from "../../loop/call-lock.js";
import { insertRunAgent, instanceThreadIdOf, runAgentThreadIdOf } from "../../state/agent-instances.js";
import { personMessagesOf } from "../../state/run-person-messages.js";
import { createWork, type Work } from "../work.js";

/** The deps of a work surface in this file: a local run authorizer, and the stops that a test does not reach. */
const WORK_DEPS = {
    runAuthorizer: createLocalRunAuthorizer(),
    stopTurn: () => Promise.reject(new Error("no turn stops in this file")),
    runCanceler: { cancel: () => Promise.reject(new Error("no run stops in this file")) },
};

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

const ANALYSIS = "analysis-wf";

/** An asymmetric matcher for a timestamp string; typed `unknown` because the matcher API returns `any`. */
const ANY_STRING: unknown = expect.any(String);
const SECRET = "pass-secret-123";

let rig: DbosTestRig;
let provider: ChatProvider = scriptedModel([]).provider;
/** The observer model of the turns. A test that runs a pass sets a script. */
let observer: ChatProvider = scriptedModel([]).provider;
let toolRuns = 0;
let parkNextWrite = false;
let parkedWrite = false;
/** Whether each transaction of the turns fails, as in an outage of the database. */
let transactionsFail = false;
let credentialAfterRestart: AuthContext | undefined = makeLocalAuth();
let credentialThrows = false;
let credentialAsync = false;
/** Gives the answer of one read of the credential in place of the other variables. */
let credentialReads: (() => ThreadCredential | undefined)[] = [];
/** The credential of the person of `sessionWithSecret`, over `auth`. */
const ofPerson = (auth: AuthContext): ThreadCredential => ({ auth, identity: { user: "user-1", org: "org-1" } });
let refuseTurnStart = false;
let turnStarted: (() => Promise<void>) | undefined;
let dropCredentialBeforeChild = false;
let credentialDelayMs = 10;
const startedTurns: { readonly analysisId: string; readonly threadId: string; readonly turnId: string; readonly origin: string }[] = [];
let signalListener: SignalListener | undefined;
let askWaitSeconds = 60;
let guardedRuns = 0;
let childProvider: ChatProvider = scriptedModel([]).provider;
let parkChildTool = false;
let childParked = false;
let childToolRuns = 0;

const TOKEN_HEADER = "x-test-token";

/** Puts the token of the credential of each model call on its request, as a host puts the headers of its billing. */
const tokenHeaders: ResolveRequestHeaders = (session) => {
    const token: unknown = Reflect.get(session.auth, "token");
    return okAsync({ [TOKEN_HEADER]: typeof token === "string" ? token : "none" });
};

const echo = defineTool({
    id: "echo",
    description: "Echo the text.",
    inputSchema: z.object({ text: z.string() }),
    view: "none",
    describeCall: (input) => `echo ${input.text}`,
    execute: (input) => {
        toolRuns += 1;
        return Promise.resolve(ok({ echoed: input.text }));
    },
});

/** A tool that asks the next write of the turn to park, thus the host stops after the tool step and before the round write. */
const crashAfter = defineTool({
    id: "crash_after",
    description: "Runs, then the host stops.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: () => {
        toolRuns += 1;
        parkNextWrite = true;
        return Promise.resolve(ok({ ran: true }));
    },
});

/** A tool that runs only after the user approves it. */
const guarded = defineTool({
    id: "guarded",
    description: "Runs after an approval.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    approval: () => ({ title: "Run the script", command: "Rscript go.R" }),
    execute: () => {
        guardedRuns += 1;
        return Promise.resolve(ok({ ran: true }));
    },
});

/** A tool of the sub-agent. When the test asks, it hangs until the cancel of its step, as a crash cuts it. */
const childPark = defineTool({
    id: "child_park",
    description: "Runs in the sub-agent.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: async () => {
        childToolRuns += 1;
        if (parkChildTool) {
            parkChildTool = false;
            childParked = true;
            const cancel = DBOS.stepStatus?.cancelSignal;
            await new Promise<void>((resolve) => cancel?.addEventListener("abort", () => resolve(), { once: true }));
            throw new Error("the step was cut by the crash");
        }
        return ok({ ran: true });
    },
});

let gateRunning = false;
let openGate: () => void = () => undefined;

/** A tool that runs until the test opens its gate. It is inline, thus a message waits for its end. */
const gateTool = defineTool({
    id: "gate",
    description: "Waits for the test.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    inline: true,
    execute: async () => {
        gateRunning = true;
        await new Promise<void>((resolve) => (openGate = resolve));
        gateRunning = false;
        return ok({ opened: true });
    },
});

const probe: { signal?: AbortSignal; messages?: ToolContext["messages"] } = {};
const probedSignal = (): AbortSignal | undefined => probe.signal;
const probedMessages = (): ToolContext["messages"] => probe.messages;

/** A tool that keeps the signal and the messages of its call, thus a test can read it after the call. */
const signalProbe = defineTool({
    id: "signal_probe",
    description: "Keeps its signal.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: (_input, ctx) => {
        probe.signal = ctx.signal;
        probe.messages = ctx.messages;
        return Promise.resolve(ok({ kept: true }));
    },
});

const lookupGates = new Map<string, () => void>();
const lookupStarted = new Set<string>();
const lookupAborted = new Set<string>();
const lookupInputs = new Map<string, unknown>();
let lookupRuns = 0;
/** The turn of the act that each slow lookup emits at its end, by the id of its call. */
const lookupActTurns = new Map<string, string | undefined>();
const emitLookupAct = bindSessionEmit(
    { emitSessionEvent: (event, session) => void (event.type === "write-file" && lookupActTurns.set(event.invocationId, session.turnId)) },
    createNoopLogger(),
);

/** A promotable tool: it shows one file card before its gate opens and one after, and it obeys its signal. */
const slowLookup = defineTool({
    id: "slow_lookup",
    description: "A slow lookup.",
    inputSchema: z.object({ gene: z.string() }),
    backgroundable: true,
    view: "none",
    describeCall: "none",
    execute: async (input, ctx) => {
        lookupRuns += 1;
        lookupInputs.set(ctx.invocationId, input);
        lookupStarted.add(ctx.invocationId);
        await ctx.emit({
            type: "data-file-reference",
            source: ctx.session.provenance,
            data: { id: `${ctx.invocationId}-before`, files: [{ path: "before.tsv" }] },
        });
        const opened = new Promise<"open">((resolve) => lookupGates.set(ctx.invocationId, () => resolve("open")));
        const stopped = new Promise<"stopped">((resolve) => ctx.signal.addEventListener("abort", () => resolve("stopped"), { once: true }));
        if ((await Promise.race([opened, stopped])) === "stopped") {
            lookupAborted.add(ctx.invocationId);
            return err({ error: "stopped", retryable: false });
        }
        await ctx.emit({
            type: "data-file-reference",
            source: ctx.session.provenance,
            data: { id: `${ctx.invocationId}-after`, files: [{ path: "after.tsv" }] },
        });
        emitLookupAct(
            {
                type: "write-file",
                analysisId: ANALYSIS,
                by: ctx.by,
                path: "after.tsv",
                hash: "h",
                size: 1,
                tool: "slow_lookup",
                invocationId: ctx.invocationId,
            },
            ctx.session,
        );
        return ok({ gene: input.gene, variants: 1284 });
    },
});

/** A promotable tool that emits one file card at each of its two gates. */
const partsLookup = defineTool({
    id: "parts_lookup",
    description: "A lookup with two progress cards.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: async (_input, ctx) => {
        lookupStarted.add(ctx.invocationId);
        for (const gate of [1, 2]) {
            await new Promise<void>((resolve) => lookupGates.set(`${ctx.invocationId}:${gate}`, resolve));
            await ctx.emit({
                type: "data-file-reference",
                source: ctx.session.provenance,
                data: { id: `${ctx.invocationId}-part-${gate}`, files: [{ path: `part-${gate}.tsv` }] },
            });
        }
        return ok({ parts: 2 });
    },
});

/** A promotable tool whose output passes the cap of a tool result, once its gate opens. */
const bigLookup = defineTool({
    id: "big_lookup",
    description: "A lookup with a large output.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: async (_input, ctx) => {
        lookupStarted.add(ctx.invocationId);
        await new Promise<void>((resolve) => lookupGates.set(ctx.invocationId, resolve));
        return ok({ rows: "r".repeat(TOOL_RESULT_CAP * 2) });
    },
});

/** A promotable tool that declares the summary of its background end. */
const countedLookup = defineTool({
    id: "counted_lookup",
    description: "A lookup that counts files.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    summarize: () => ({ text: "3 files", ref: "files-ref" }),
    execute: async (_input, ctx) => {
        lookupStarted.add(ctx.invocationId);
        await new Promise<void>((resolve) => lookupGates.set(ctx.invocationId, resolve));
        return ok({ files: ["a", "b", "c"] });
    },
});

const RESEARCHER = "test-researcher";
const researcherAgent = { id: RESEARCHER, systemPrompt: "Research.", model: "scripted-model", tools: [childPark], maxIterations: 4 };

/** The answer of each child to the question of a changed body, in the order of the runs of the body. */
const researcherPatched: boolean[] = [];

/** The ledger of the model calls of the turns of this file, by owner and call. */
const usageRows: LlmUsageRecord[] = [];
const recordingUsage: UsageRecorder = {
    record: (record) => {
        usageRows.push(record);
        return okAsync(undefined);
    },
};

const researcher = registerSubAgent<{ readonly brief: string }, string>(RESEARCHER, async ({ payload, ctx, loop, patched }) => {
    researcherPatched.push(await patched("test-researcher-change"));
    const { messages } = await runLoop(researcherAgent, [{ role: "user", content: payload.brief }], forSubAgent(ctx.session, RESEARCHER), {
        ...loop,
        provider: childProvider,
        usageRecorder: recordingUsage,
    });
    return finalText(messages);
});

const research = defineTool({
    id: "research",
    description: "Research a brief in a sub-agent.",
    inputSchema: z.object({ brief: z.string() }),
    resultCap: TOOL_RESULT_CAP * 2,
    view: "none",
    describeCall: "none",
    startsWorkflow: true,
    concurrent: true,
    execute: async (input, ctx) => {
        // A child that a recovery runs in a new process finds no credential in the cache of that process.
        if (dropCredentialBeforeChild && ctx.session.scope.kind === "analysis" && ctx.session.scope.threadId !== undefined)
            turnCredentials.drop(ctx.session.scope.threadId);
        const report = await researcher(input, ctx);
        return ok({ report });
    },
});

/** A workflow with the input of a turn that no controller of this process runs, as a turn of a different process. */
const standInTurn = DBOS.registerWorkflow(
    async (_input: { readonly threadId: string }): Promise<void> => {
        await DBOS.recv<string>("never", 60);
    },
    { name: "test-stand-in-turn" },
);

/** A workflow that waits until its cancel, under the id of a child of a child. */
const neverStarts = DBOS.registerWorkflow(() => Promise.reject(new Error("no process starts this workflow")), { name: "chat-turn-test-never-starts" });

/** A workflow with a child that stays in its queue, because no process reads the queue. */
const turnWithQueuedChild = DBOS.registerWorkflow(
    async (): Promise<void> => {
        await DBOS.startWorkflow(neverStarts, { workflowID: `${String(DBOS.workflowID)}-s1`, queueName: "queue-of-no-process" })();
        await DBOS.recv<string>("never", 60);
    },
    { name: "chat-turn-test-queued-child" },
);

const parkedGrandchild = DBOS.registerWorkflow(
    async (): Promise<void> => {
        await DBOS.recv<string>("never", 60);
    },
    { name: "test-parked-grandchild" },
);

/** A run that calls the research tool outside a chat turn, thus its calls have no promotion. */
const researchRun = DBOS.registerWorkflow(
    async (): Promise<string> => {
        const { messages } = await runLoop(
            { id: "run-agent", systemPrompt: "Run.", model: "scripted-model", tools: [research], maxIterations: 3 },
            [{ role: "user", content: "go" }],
            { ...makeSession({ agentId: "run-agent", callPath: ["run-agent"] }), runFrame: { runId: "run-research", stepId: "step-1" } },
            { provider, emit: () => undefined, signal: new AbortController().signal },
        );
        return finalText(messages);
    },
    { name: "test-research-run" },
);

const PAUSING_RESEARCHER = "test-pausing-researcher";

/** A sub-agent that pauses with the work of its turn, as the assembly registers each sub-agent. */
const pausingResearcher = registerSubAgent<{ readonly brief: string }, string>(
    PAUSING_RESEARCHER,
    async ({ payload, ctx, loop }) => {
        const { messages } = await runLoop(
            { ...researcherAgent, id: PAUSING_RESEARCHER },
            [{ role: "user", content: payload.brief }],
            forSubAgent(ctx.session, PAUSING_RESEARCHER),
            { ...loop, provider: childProvider },
        );
        return finalText(messages);
    },
    (work, waiter, emit) => workPause({ pool: rig.pool, ...work, waiter, emit, waitTimes: SHORT_WAIT_TIMES }),
);

const pausingResearch = defineTool({
    id: "pausing_research",
    description: "Research a brief in a sub-agent that can pause.",
    inputSchema: z.object({ brief: z.string() }),
    view: "none",
    describeCall: "none",
    startsWorkflow: true,
    concurrent: true,
    execute: async (input, ctx) => {
        if (dropCredentialBeforeChild && ctx.session.scope.kind === "analysis") turnCredentials.drop(ctx.session.scope.threadId ?? "");
        return ok({ report: await pausingResearcher(input, ctx) });
    },
});

/** The model of the planner, which a test sets. */
let plannerProvider: ChatProvider = scriptedModel([]).provider;
let agentInstances: AgentInstances | undefined;
/** The instances of the threads of this file, made at the first use, when the pool of the rig exists. */
function instancesOfRig(): AgentInstances {
    agentInstances ??= createAgentInstances({
        pool: rig.pool,
        kinds: defaultKindRegistry(),
        watches: createThreadWatches(() => (signalListener ??= createSignalListener(rig.pool))),
        wake: () => Promise.resolve(),
    });
    return agentInstances;
}

/** `start_agent` and `send_to_agent` over the planner workflow of the harness. */
const plannerRole = createPlannerRole(
    {
        conversation: {
            get provider() {
                return plannerProvider;
            },
            model: "scripted-model",
        },
        get pool() {
            return rig.pool;
        },
        services: testCatalogServices(createInMemoryCatalog()),
        workspace: {
            workspaceFs: makeFakeWorkspaceFs(),
            get pool() {
                return rig.pool;
            },
        },
        get instances() {
            return instancesOfRig();
        },
    },
    (name, body, options) => registerSubAgent(name, body, undefined, options),
);
/** A run agent that answers a message after its run with no model call. */
const runRole: AgentRole = {
    kind: "run",
    startable: false,
    purpose: "runs.",
    firstMessage: (start) => start.brief,
    direct: () => Promise.reject(new Error("a run agent runs only as an instance")),
    turn: () => Promise.resolve({ answer: "It used the lower threshold." }),
};
const agentTools = createAgentTools({
    roles: [plannerRole, runRole],
    instances: {
        get instances() {
            return instancesOfRig();
        },
        get pool() {
            return rig.pool;
        },
    },
    order: createCallLock(),
});

const agent = {
    id: "conversation-agent",
    systemPrompt: "Test.",
    model: "scripted-model",
    tools: [
        echo,
        crashAfter,
        guarded,
        research,
        pausingResearch,
        gateTool,
        signalProbe,
        slowLookup,
        partsLookup,
        bigLookup,
        countedLookup,
        ...agentTools,
        // The loop keeps the text of a cut result only for an agent that can read it again.
        createReadToolOutputTool(createToolOutputStore({ query: (text, values) => rig.pool.query(text, values) })),
    ],
    maxIterations: 6,
};

/**
 * The pool of the turn. A parked write waits for the cancel of its step, thus the cancel of the test cuts the step
 * before its checkpoint, as a crash does.
 */
function turnPool(): Querier & Connectable {
    return {
        query: (text, values) => rig.pool.query(text, values),
        async connect() {
            if (transactionsFail) throw new Error("the database does not answer");
            if (parkNextWrite) {
                parkNextWrite = false;
                parkedWrite = true;
                const cancel = DBOS.stepStatus?.cancelSignal;
                await new Promise<void>((resolve) => cancel?.addEventListener("abort", () => resolve(), { once: true }));
                throw new Error("the write was cut by the crash");
            }
            return rig.pool.connect();
        },
    };
}

/** The tools that a test adds to the agent. */
let extraTools: Tool[] = [];
/** The compaction rules of the agent of a test that compacts. Absent: the agent never compacts. */
let compactionRules: CompactionRules | undefined;

/** The owner of the personal catalog of each build of the chat agent. */
const chatOwners: CatalogOwner[] = [];
/** The catalog service of the host: while it is down, each build of the chat agent fails and counts. */
const catalogService = { down: false, failures: 0 };

const agents: ThreadAgentResolver = {
    forThread: (threadType) => {
        if (threadType !== "conversation") return err({ type: "unregistered_thread_type", threadType });
        const declared = { ...agent, tools: [...agent.tools, ...extraTools] };
        const fixed = fixedTurnAgent(compactionRules === undefined ? declared : { ...declared, compaction: compactionRules });
        return ok({
            ...fixed,
            forTurn: async (turn) => {
                chatOwners.push(ownerOf("chat", turn.session));
                if (!catalogService.down) return fixed.forTurn(turn);
                catalogService.failures += 1;
                return Promise.reject(new HostOutage("the catalog service restarts"));
            },
        });
    },
};

/** The view that the port gives each turn. A test sets it, and the next turn reads it. */
let projectView: ProjectView = EMPTY_PROJECT_VIEW;

const turns = registerChatTurns({
    get pool() {
        return turnPool();
    },
    resolveProjectView: () => Promise.resolve(projectView),
    readAccess: refusingReadAccess,
    agents,
    get provider() {
        return provider;
    },
    get observer() {
        return { provider: observer, model: "small-test" };
    },
    usageRecorder: recordingUsage,
    signals: () => (signalListener ??= createSignalListener(rig.pool)),
    credentialFor: () => {
        const read = credentialReads.shift();
        if (read !== undefined) return read();
        if (credentialThrows) throw new Error("the host lost its keys");
        const credential = credentialAfterRestart === undefined ? undefined : ofPerson(credentialAfterRestart);
        return credentialAsync ? Bun.sleep(credentialDelayMs).then(() => credential) : credential;
    },
    onTurnStarted: (turn) => {
        startedTurns.push(turn);
        if (refuseTurnStart) throw new Error("the host refused the turn");
        return turnStarted?.();
    },
    get askGateway() {
        return createAskGateway({ pool: rig.pool });
    },
    get askWaitSeconds() {
        return askWaitSeconds;
    },
    waitTimes: SHORT_WAIT_TIMES,
});

async function askOf(threadId: string): Promise<{ id: string; status: string } | undefined> {
    const { rows } = await rig.pool.query<{ id: string; status: string }>("SELECT id, status FROM cortex_asks WHERE thread_id = $1", [threadId]);
    return rows[0];
}

/** A session whose credential holds a secret, thus a test can look for it in the stored input. */
function sessionWithSecret(token = SECRET) {
    return {
        identity: { user: "user-1", org: "org-1" },
        scope: { kind: "analysis" as const, analysisId: ANALYSIS, projectId: "p1" },
        auth: Object.assign(makeLocalAuth(), { token }),
    };
}

/** Another person with access to the same analysis, under their own credential. */
function secondPerson() {
    return { ...sessionWithSecret("the credential of the second person"), identity: { user: "user-2", org: "org-2" } };
}

/** The count of the messages that each resume and hold sent to a waiting workflow. DBOS keeps a consumed message. */
async function messagesTo(workflowId: string): Promise<number> {
    const { rows } = await rig.pool.query("SELECT 1 FROM dbos.notifications WHERE destination_uuid = $1 AND topic LIKE 'pause:%'", [workflowId]);
    return rows.length;
}

async function readAll(turnId: string): Promise<ChatFrame[]> {
    const frames: ChatFrame[] = [];
    for await (const frame of turns.read(turnId)) frames.push(frame);
    return frames;
}

const textOf = (frames: readonly ChatFrame[]): string => frames.map((frame) => (frame.type === "text-delta" ? frame.text : "")).join("");

async function startTurn(threadId: string, userInput = "hello"): Promise<string> {
    const started = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput });
    if (started.kind !== "started") throw new Error(`the turn did not start: ${started.kind}`);
    return started.turnId;
}

async function turnRecords(threadId: string): Promise<{ status: string; reason: string | null }[]> {
    const { rows } = await rig.pool.query<{ status: string; reason: string | null }>(
        "SELECT status, reason FROM cortex_thread_turns WHERE thread_id = $1 ORDER BY start_seq",
        [threadId],
    );
    return rows;
}

/** Whether the thread is free and its items wait for the next turn of a person. */
async function waitsForPerson(threadId: string): Promise<boolean> {
    const { rows } = await rig.pool.query(
        "SELECT FROM cortex_analysis_threads WHERE thread_id = $1 AND active_turn_id IS NULL AND waits_for_person_since IS NOT NULL",
        [threadId],
    );
    return rows.length === 1;
}

/** The last turn that a wake or a person started on the thread. */
async function turnOf(threadId: string): Promise<string> {
    let turnId: string | null | undefined;
    await waitUntilAsync(async () => {
        const { rows } = await rig.pool.query<{ turn_id: string | null }>(
            "SELECT turn_id FROM cortex_thread_turns WHERE thread_id = $1 ORDER BY start_seq DESC LIMIT 1",
            [threadId],
        );
        turnId = rows[0]?.turn_id;
        return turnId !== null && turnId !== undefined;
    });
    return z.string().parse(turnId);
}

async function roles(threadId: string): Promise<string[]> {
    return (await createThreadHistory(rig.pool).loadRecent(threadId))._unsafeUnwrap().map((message) => message.role);
}

/** The stored result of a `chat-turn.prepare` step: SuperJSON puts the value of the step under `json`. */
const StoredPrepareSchema = z.looseObject({ json: z.looseObject({ model: z.string() }) });

/** Removes `model` from the stored result of the `chat-turn.prepare` step of a turn, as a turn of an earlier harness stored it. */
async function dropStoredModel(turnId: string, model: string): Promise<void> {
    const { rows } = await rig.pool.query<{ output: string }>(
        "SELECT output FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = 'chat-turn.prepare'",
        [turnId],
    );
    expect(rows).toHaveLength(1);
    const {
        json: { model: stored, ...result },
        ...envelope
    } = parseJsonAs(rows[0]?.output ?? "", StoredPrepareSchema);
    expect(stored).toBe(model);
    await rig.pool.query("UPDATE dbos.operation_outputs SET output = $2 WHERE workflow_uuid = $1 AND function_name = 'chat-turn.prepare'", [
        turnId,
        JSON.stringify({ ...envelope, json: result }),
    ]);
}

/** A model request that hangs until the cancel or the stop of its turn. */
function hanging(onHang: () => void): ScriptStep {
    return (call) => {
        onHang();
        return new Promise<ScriptEntry>((resolve) => {
            call.abortSignal?.addEventListener("abort", () => resolve({ fail: call.abortSignal?.reason }), { once: true });
        });
    };
}

beforeAll(async () => {
    rig = await setupDbosForTests("chat_turn_workflow");
    // The memory tool reads the pool of the rig, thus it joins the agent after the rig starts.
    agent.tools.push(
        createRememberTool({
            memory: createPostgresMemory({ pool: rig.pool }),
            findQuotedUserTurn: (args) => findQuotedUserTurn(rig.pool, args),
        }),
    );
});

afterAll(async () => {
    await signalListener?.close();
    await rig.drop();
});

describe("a chat turn as a workflow", () => {
    it("streams the turn, stores it, and keeps the credential out of the stored input", async () => {
        provider = scriptedModel([callTools(toolCall("c1", "echo", { text: "a" })), reply([text("Hi there.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const frames = await readAll(turnId);

        expect(textOf(frames)).toBe("Hi there.");
        expect(frames.filter((frame) => frame.type === "tool-finished")).toMatchObject([{ outcome: "ok", detail: "echo a" }]);
        expect(frames.at(-1)?.type).toBe("finish");
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        expect(await turns.outcome(turnId)).toMatchObject({ status: "done", opened: true, finishReason: "stop", fallbackText: "Hi there." });
        expect((await roles(threadId)).filter((role) => role !== "user")).toEqual(["assistant", "tool", "assistant"]);
        const status = await DBOS.getWorkflowStatus(turnId);
        expect(JSON.stringify(status?.input)).not.toContain(SECRET);
    });

    it("gives the project map in a context record of the turn, and the same system prompt in each project", async () => {
        const scripted = scriptedModel([reply([text("One.")]), reply([text("Two.")])]);
        provider = scripted.provider;
        projectView = {
            project: { indexRoots: [{ indexRootId: "s1", name: "Raw reads", root: { hostPath: "/sources/s1" }, protected: false }] },
            output: null,
            outputsProtected: false,
            siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
        };
        try {
            await readAll(await startTurn(`thread-${rig.nextWorkflowId()}`));
            projectView = EMPTY_PROJECT_VIEW;
            const other = sessionWithSecret();
            const opened = await turns.open(
                { ...other, scope: { ...other.scope, projectId: "p2" } },
                { analysisId: ANALYSIS, messageId: randomUUID(), threadId: `thread-${rig.nextWorkflowId()}`, userInput: "hello" },
            );
            if (opened.kind !== "started") throw new Error(`the turn did not start: ${opened.kind}`);
            await readAll(opened.turnId);
        } finally {
            projectView = EMPTY_PROJECT_VIEW;
        }

        const [first, second] = scripted.calls;
        expect(promptTexts(first).find((entry) => entry.startsWith("user:[Project Map]"))).toContain('- /B "Cohort B"');
        expect(promptTexts(second).find((entry) => entry.startsWith("user:[Project Map]"))).toBe(
            "user:[Project Map]\nThis analysis reads no project file and no other analysis.",
        );
        const system = (call: typeof first) => JSON.stringify(call?.prompt.filter((message) => message.role === "system"));
        expect(system(first)).toBe(system(second));
        expect(system(first)).not.toContain("Cohort B");
    });

    it("moves the analysis to the project of the scope of an open", async () => {
        provider = scriptedModel([reply([text("Moved.")])]).provider;
        (await setAnalysisProject(rig.pool, ANALYSIS, "p-earlier"))._unsafeUnwrap();

        await readAll(await startTurn(`thread-${rig.nextWorkflowId()}`));

        const { rows } = await rig.pool.query<{ project_id: string }>("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = $1", [ANALYSIS]);
        expect(rows).toEqual([{ project_id: "p1" }]);
    });

    it("streams and stores no frame of a quiet memory write, and the write lands", async () => {
        const scripted = scriptedModel([
            callTools(
                toolCall("c1", "remember", {
                    scope: "analysis",
                    type: "goal",
                    text: "Find the drivers of resistance",
                    quote: "find the drivers of resistance",
                }),
            ),
            reply([text("Noted.")]),
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "Let us find the drivers of resistance.");
        const frames = await readAll(turnId);

        expect(textOf(frames)).toBe("Noted.");
        expect(frames.filter((frame) => frame.type === "tool-started" || frame.type === "tool-finished")).toEqual([]);
        expect(JSON.stringify(await transcriptOf(threadId))).not.toContain("remember");
        expect(JSON.stringify((await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap())).toContain('"toolName":"remember"');
        const recalled = (
            await createPostgresMemory({ pool: rig.pool }).recall({ scope: { kind: "analysis", analysisId: ANALYSIS }, query: "drivers of resistance" })
        )._unsafeUnwrap();
        expect(
            recalled.kind === "analysis" && recalled.hits.some((hit) => hit.entry.type === "goal" && hit.entry.text === "Find the drivers of resistance"),
        ).toBe(true);
    });

    it("continues a crash after a tool step from the checkpoints, and the display of the round keeps the tool part", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([callTools(toolCall("c1", "crash_after", {})), reply([text("Done after the crash.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        await handle.getResult();

        expect(toolRuns).toBe(1);
        expect(scripted.calls).toHaveLength(2);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const stored = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap();
        expect(JSON.stringify(stored)).toContain('"toolName":"crash_after"');
        expect(textOf(await readAll(turnId))).toBe("Done after the crash.");
    });

    it("replays a pass of the observation log after a crash, and the observer model gets no second request", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        compactionRules = { hardCap: 1_000 };
        const observerModel = scriptedModel([reply([text("- [high] The user said hello.")]), reply([text('{"preferences":[],"entries":[]}')])]);
        observer = observerModel.provider;
        const scripted = scriptedModel([
            reply([toolCall("c1", "echo", { text: "a" })], "tool-calls", { inputTokens: 5_000 }),
            callTools(toolCall("c2", "crash_after", {})),
            reply([text("Done after the crash.")]),
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        let turnId = "";
        try {
            turnId = await startTurn(threadId);
            await waitUntil(() => parkedWrite);
            const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
            await handle.getResult();
        } finally {
            compactionRules = undefined;
            observer = scriptedModel([]).provider;
        }

        expect(observerModel.calls).toHaveLength(2);
        expect(scripted.calls).toHaveLength(3);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const rows = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap().flat();
        const { startedAtMs } = z
            .object({ startedAtMs: z.number() })
            .loose()
            .parse((await DBOS.getWorkflowStatus(turnId))?.input?.[0]);
        expect(rows.flatMap((row) => (compactionMarkerOf(row.message)?.kind === "observation" ? [row.message.content] : []))).toEqual([
            `[Observation Log]\n## ${new Date(startedAtMs).toISOString().slice(0, 10)}\n\n- [high] The user said hello.`,
        ]);
    }, 30_000);

    it("replays a turn-start pass after a crash, and the observer model gets no second request", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        compactionRules = { hardCap: 1_000 };
        const observerModel = scriptedModel([reply([text("- [high] The user asked an earlier question.")]), reply([text('{"preferences":[],"entries":[]}')])]);
        observer = observerModel.provider;
        const scripted = scriptedModel([callTools(toolCall("c1", "crash_after", {})), reply([text("Done after the crash.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        unwrapOrThrow(await createThreadStore(rig.pool).createThread({ userId: "user-1", threadId, analysisId: ANALYSIS, title: "A chat" }));
        const earlier = withRequestInputTokens({ role: "assistant", content: [{ type: "text", text: "an earlier answer" }] }, 5_000);
        unwrapOrThrow(
            await createThreadHistory(rig.pool).appendTurn(threadId, {
                modelMessages: [{ role: "user", content: "an earlier question" }, earlier],
                displayMessages: [],
            }),
        );

        try {
            const turnId = await startTurn(threadId);
            await waitUntil(() => parkedWrite);
            const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
            await handle.getResult();
        } finally {
            compactionRules = undefined;
            observer = scriptedModel([]).provider;
        }

        expect(observerModel.calls).toHaveLength(2);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const rows = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap().flat();
        expect(rows.filter((row) => compactionMarkerOf(row.message)?.kind === "observation")).toHaveLength(1);
        expect(rows.findIndex((row) => compactionMarkerOf(row.message) !== undefined)).toBeLessThan(rows.findIndex((row) => row.turn !== undefined));
    }, 30_000);

    /** The messages of a client that read each frame of the turns, and the messages of a client that reloads the thread. */
    async function liveAndStored(threadId: string, turnIds: readonly string[]) {
        const shownOf = (messages: readonly ChatMessage[]) => messages.map(({ id, role, parts }) => ({ id, role, parts }));
        let live: ChatMessage[] = [];
        for (const turnId of turnIds) {
            let assistantId = `reply-${turnId}`;
            for await (const { offset: _offset, ...frame } of turns.read(turnId)) ({ messages: live, assistantId } = applyChatFrame(live, frame, assistantId));
        }
        const rows = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap().flat();
        return { live: shownOf(live), stored: shownOf(storedMessagesToChat(rows)) };
    }

    /** What a person reads of a message: its text, or the name of each other part. */
    const linesOf = (messages: readonly Pick<ChatMessage, "parts">[]): string[] =>
        messages.map((message) => message.parts.map((part) => (part.type === "text" ? part.text : part.type)).join(" | "));

    /** The end of a turn. It comes after the end of its stream, and the thread is free only then. */
    const endOf = (turnId: string): Promise<unknown> => DBOS.retrieveWorkflow(turnId).getResult();

    /** Run the turns of one thread in order. The observer model has the log of one pass, thus a second pass fails its turn. */
    async function runCompactingTurns(script: readonly ScriptStep[], inputs: readonly string[], drive: (turnId: string) => Promise<unknown>) {
        credentialAfterRestart = makeLocalAuth();
        compactionRules = { hardCap: 1_000 };
        const observerModel = scriptedModel([reply([text("- [high] The user asked questions.")]), reply([text('{"preferences":[],"entries":[]}')])]);
        observer = observerModel.provider;
        provider = scriptedModel([...script]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnIds: string[] = [];
        try {
            for (const input of inputs) {
                const turnId = await startTurn(threadId, input);
                turnIds.push(turnId);
                await drive(turnId);
            }
        } finally {
            compactionRules = undefined;
            observer = scriptedModel([]).provider;
        }
        expect(observerModel.calls).toHaveLength(2);
        return liveAndStored(threadId, turnIds);
    }

    it("shows each message one time and one divider after a pass at the start of a turn, live and after a reload", async () => {
        const { live, stored } = await runCompactingTurns(
            [
                reply([text("First answer.")]),
                reply([text("Second answer.")], "stop", { inputTokens: 5_000 }),
                reply([text("Third answer.")]),
                reply([text("Fourth answer.")]),
            ],
            ["one", "two", "three", "four"],
            endOf,
        );

        expect(linesOf(stored)).toEqual([
            "one",
            "First answer.",
            "two",
            "Second answer.",
            "data-compaction",
            "three",
            "Third answer.",
            "four",
            "Fourth answer.",
        ]);
        expect(live).toEqual(stored);
    }, 30_000);

    it("shows each message one time and one divider after a pass during a turn, live and after a reload", async () => {
        const { live, stored } = await runCompactingTurns(
            [
                reply([text("I echo."), toolCall("c1", "echo", { text: "a" })], "tool-calls", { inputTokens: 5_000 }),
                reply([text("First answer.")]),
                reply([text("Second answer.")]),
            ],
            ["one", "two"],
            endOf,
        );

        expect(linesOf(stored)).toEqual(["one", "I echo. | tool-call", "data-compaction", "First answer.", "two", "Second answer."]);
        expect(live).toEqual(stored);
    }, 30_000);

    it("shows each message one time and one divider when a turn that started with a pass recovers after a crash", async () => {
        parkedWrite = false;
        let turnsRun = 0;
        const { live, stored } = await runCompactingTurns(
            [
                reply([text("First answer.")], "stop", { inputTokens: 5_000 }),
                callTools(toolCall("c1", "crash_after", {})),
                reply([text("Second answer.")]),
                reply([text("Third answer.")]),
            ],
            ["one", "two", "three"],
            async (turnId) => {
                turnsRun += 1;
                if (turnsRun !== 2) return endOf(turnId);
                await waitUntil(() => parkedWrite);
                const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
                return handle.getResult();
            },
        );

        expect(linesOf(stored)).toEqual(["one", "First answer.", "data-compaction", "two", "tool-call | Second answer.", "three", "Third answer."]);
        expect(live).toEqual(stored);
    }, 30_000);

    it("shows each message one time and one divider when a turn that compacted between two requests recovers after a crash", async () => {
        parkedWrite = false;
        const { live, stored } = await runCompactingTurns(
            [
                reply([text("I echo."), toolCall("c1", "echo", { text: "a" })], "tool-calls", { inputTokens: 5_000 }),
                callTools(toolCall("c2", "crash_after", {})),
                reply([text("First answer.")]),
            ],
            ["one"],
            async (turnId) => {
                await waitUntil(() => parkedWrite);
                const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
                return handle.getResult();
            },
        );

        expect(linesOf(stored)).toEqual(["one", "I echo. | tool-call", "data-compaction", "tool-call | First answer."]);
        expect(live).toEqual(stored);
    }, 30_000);

    it("names the origin of a wake turn on the reply that follows a pass at its start", async () => {
        credentialAfterRestart = makeLocalAuth();
        compactionRules = { hardCap: 1_000 };
        observer = scriptedModel([reply([text("- [high] The user asked a question.")]), reply([text('{"preferences":[],"entries":[]}')])]).provider;
        provider = scriptedModel([reply([text("First answer.")], "stop", { inputTokens: 5_000 }), reply([text("The result is in.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        try {
            await endOf(await startTurn(threadId));
            (await putItem(rig.pool, doneItemOf(threadId, "after-pass")))._unsafeUnwrap();
            await turns.background.wake(threadId);
            const turnId = wakeTurnIdOf("call.done:after-pass");
            const frames = await readAll(turnId);
            const replyId = (await transcriptOf(threadId)).at(-1)?.id;
            expect(frames.find((frame) => frame.type === "message-start" && frame.messageId === replyId)).toMatchObject({ origin: "notification" });
        } finally {
            compactionRules = undefined;
            observer = scriptedModel([]).provider;
        }
    }, 30_000);

    it("scenario: a failed observer request pauses the turn — the retry gives the log, and the turn continues", async () => {
        compactionRules = { hardCap: 1_000 };
        const observerModel = scriptedModel(
            [{ fail: unavailable() }, reply([text("- [high] The user said hello.")]), reply([text('{"preferences":[],"entries":[]}')])],
            { maxRetries: 0 },
        );
        observer = observerModel.provider;
        provider = scriptedModel([reply([toolCall("c1", "echo", { text: "a" })], "tool-calls", { inputTokens: 5_000 }), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        try {
            const turnId = await startTurn(threadId);
            const beforePause = await readUntil(turnId, (frame) => frame.type === "data-pause");
            expect(beforePause.at(-1)).toMatchObject({ type: "data-pause", state: "retrying", cause: { kind: "outage" } });
            expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
            await DBOS.retrieveWorkflow(turnId).getResult();
        } finally {
            compactionRules = undefined;
            observer = scriptedModel([]).provider;
        }

        expect(observerModel.calls).toHaveLength(3);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const rows = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap().flat();
        expect(rows.filter((row) => compactionMarkerOf(row.message)?.kind === "observation")).toHaveLength(1);
    }, 30_000);

    it("runs no pass in a turn that started before the observation log, past the hard cap", async () => {
        compactionRules = { hardCap: 1_000 };
        const observerModel = scriptedModel([]);
        observer = observerModel.provider;
        provider = scriptedModel([reply([toolCall("c1", "echo", { text: "a" })], "tool-calls", { inputTokens: 5_000 }), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        // A patch that gives false with no record makes the body run the operations of a turn from before the upgrade.
        const realPatch = DBOS.patch.bind(DBOS);
        const patch = spyOn(DBOS, "patch").mockImplementation((name) => (name === "observation-log" ? Promise.resolve(false) : realPatch(name)));

        try {
            const turnId = await startTurn(threadId);
            await DBOS.retrieveWorkflow(turnId).getResult();
        } finally {
            patch.mockRestore();
            compactionRules = undefined;
            observer = scriptedModel([]).provider;
        }

        expect(observerModel.calls).toHaveLength(0);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
    }, 30_000);

    it("gives the user message of an open the message id of the host, in the first frame and in the stored display", async () => {
        provider = scriptedModel([reply([text("Hello.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const messageId = `m-1-${threadId}`;

        const started = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId, threadId, userInput: "hello" });
        if (started.kind !== "started") throw new Error("the turn did not start");
        const frames = await readAll(started.turnId);

        expect(frames[0]).toMatchObject({ type: "message-start", role: "user", messageId });
        const users = (await transcriptOf(threadId)).filter((message) => message.role === "user");
        expect(users.map((message) => message.id)).toEqual([messageId]);
    });

    it("stores the text before a tool call ahead of its part, in the order of the stream", async () => {
        provider = scriptedModel([callTools(text("Let me look."), toolCall("c1", "echo", { text: "a" })), reply([text("Found it.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const frames = await readAll(turnId);

        const assistants = (await transcriptOf(threadId)).filter((message) => message.role === "assistant");
        expect(assistants).toHaveLength(1);
        expect(partOrderOf(assistants[0])).toEqual(["Let me look.", "tool-call", "Found it."]);
        const assistantId = frames.find((frame) => frame.type === "message-start" && frame.role === "assistant");
        if (assistantId?.type !== "message-start") throw new Error("the stream has no assistant message-start");
        const folded = frames.reduce<ChatMessage[]>((messages, frame) => applyChatFrame(messages, frame, assistantId.messageId).messages, []);
        expect(partOrderOf(folded.find((message) => message.role === "assistant"))).toEqual(["Let me look.", "tool-call", "Found it."]);
    });

    it("names the author on the user message-start frame and in the fold", async () => {
        provider = scriptedModel([reply([text("Hi.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const opened = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "hello", author: "u1" });
        if (opened.kind !== "started") throw new Error(`the turn did not start: ${opened.kind}`);
        const frames = await readAll(opened.turnId);

        const userStart = frames.find((frame) => frame.type === "message-start" && frame.role === "user");
        expect(userStart).toMatchObject({ type: "message-start", role: "user", text: "hello", author: "u1" });
        const folded = frames.reduce<ChatMessage[]>((messages, frame) => applyChatFrame(messages, frame, "assistant-id").messages, []);
        expect(folded.find((message) => message.role === "user")?.author).toBe("u1");
    });

    it("gives the user message-start frame no author key when the open names none", async () => {
        provider = scriptedModel([reply([text("Hi.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const frames = await readAll(await startTurn(threadId));

        const userStart = frames.find((frame) => frame.type === "message-start" && frame.role === "user");
        expect(userStart).toBeDefined();
        expect(Object.keys(userStart ?? {})).not.toContain("author");
    });

    it("keeps the order of the stream when the turn recovers after its tool step", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([callTools(text("Running it."), toolCall("c1", "crash_after", {})), reply([text("Done after the crash.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        await handle.getResult();

        expect(toolRuns).toBe(1);
        const assistants = (await transcriptOf(threadId)).filter((message) => message.role === "assistant");
        expect(assistants).toHaveLength(1);
        expect(partOrderOf(assistants[0])).toEqual(["Running it.", "tool-call", "Done after the crash."]);
    });

    it("retries a model call that fails before its first output part as a whole, and the turn does not pause", async () => {
        provider = scriptedModel([{ fail: unavailable() }, reply([text("the retry")])], { maxRetries: 1 }).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const frames = await readAll(turnId);

        expect(textOf(frames)).toBe("the retry");
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const stored = await transcriptOf(threadId);
        const assistants = stored.filter((message) => message.role === "assistant");
        expect(assistants).toHaveLength(1);
        expect(partOrderOf(assistants[0])).toEqual(["the retry"]);
        expect(stored.flatMap((message) => message.parts.filter((part) => part.type === "data-pause"))).toEqual([]);
    }, 30_000);

    it("gives a reader the text of a model call before the call ends", async () => {
        const release = gate();
        provider = plannedModel([{ deltas: ["First text. ", () => release.opened, "The rest."], end: "finish" }]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const first = await readUntil(turnId, (frame) => frame.type === "text-delta");

        expect(textOf(first)).toBe("First text. ");
        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("PENDING");
        release.open();
        await DBOS.retrieveWorkflow(turnId).getResult();
        expect(textOf(await readAll(turnId))).toBe("First text. The rest.");
    }, 30_000);

    it("pauses a turn whose model call fails after a text, and the continuation follows the text", async () => {
        const scripted = scriptedModel([{ breakAfter: [text("Half of the ")], error: unavailable() }, reply([text("answer.")])], { maxRetries: 1 });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const beforePause = await readUntil(turnId, (frame) => frame.type === "data-pause");

        expect(textOf(beforePause)).toBe("Half of the ");
        expect(beforePause.at(-1)).toMatchObject({ type: "data-pause", state: "retrying", cause: { kind: "outage" } });
        expect(scripted.calls).toHaveLength(1);

        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(scripted.calls).toHaveLength(2);
        const prompt = JSON.stringify(scripted.calls[1]?.prompt);
        expect(prompt).toContain("Half of the ");
        expect(prompt).toContain(CONTINUE_REQUEST.slice(1, 40));
        expect(textOf(await readAll(turnId))).toBe("Half of the answer.");
        const assistants = (await transcriptOf(threadId)).filter((message) => message.role === "assistant");
        expect(assistants).toHaveLength(1);
        expect(textPartsOf(assistants[0])).toBe("Half of the answer.");
    }, 30_000);

    it("ends each read of the stream within 5 seconds after a host leaves a read of a paused turn", async () => {
        const scripted = scriptedModel([{ breakAfter: [text("Half of the ")], error: unavailable() }, reply([text("answer.")])], { maxRetries: 1 });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        let open = 0;
        let lastEndedAt = 0;
        const readStream = DBOS.readStream.bind(DBOS);
        const spy = spyOn(DBOS, "readStream").mockImplementation(async function* <T>(...args: Parameters<typeof DBOS.readStream>) {
            open += 1;
            try {
                yield* readStream<T>(...args);
            } finally {
                open -= 1;
                lastEndedAt = Date.now();
            }
        });
        try {
            const turnId = await startTurn(threadId);
            let leftAt = 0;
            for await (const frame of turns.read(turnId)) {
                if (frame.type !== "data-pause") continue;
                leftAt = Date.now();
                break;
            }

            const deadline = leftAt + 6_000;
            while (open > 0 && Date.now() < deadline) await Bun.sleep(50);

            expect(open).toBe(0);
            expect(lastEndedAt - leftAt).toBeLessThan(5_000);
            await work.resume(sessionWithSecret(), turnId);
            await DBOS.retrieveWorkflow(turnId).getResult();
        } finally {
            spy.mockRestore();
        }
    }, 30_000);

    it("keeps the partial reply of a failed model call when the turn recovers during the pause", async () => {
        const scripted = scriptedModel([{ breakAfter: [text("Half of the ")], error: unavailable() }, reply([text("answer.")])], { maxRetries: 1 });
        provider = scripted.provider;
        credentialAfterRestart = makeLocalAuth();
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await pausedWorkOf(turnId);
        const handle = await recoverAtCrashPoint(turnId, () => true, { ended: executionLeft(turnId, 15_000) });

        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        await handle.getResult();

        expect(scripted.calls).toHaveLength(2);
        const prompt = JSON.stringify(scripted.calls[1]?.prompt);
        expect(prompt).toContain("Half of the ");
        expect(prompt).toContain(CONTINUE_REQUEST.slice(1, 40));
        const assistants = (await transcriptOf(threadId)).filter((message) => message.role === "assistant");
        expect(assistants).toHaveLength(1);
        expect(textPartsOf(assistants[0])).toBe("Half of the answer.");
    }, 30_000);

    it("replays the recorded operations of a turn that paused before the partial reply was recorded", async () => {
        const scripted = scriptedModel([{ breakAfter: [text("Half of the ")], error: unavailable() }, reply([text("answer.")])], { maxRetries: 1 });
        provider = scripted.provider;
        credentialAfterRestart = makeLocalAuth();
        const threadId = `thread-${rig.nextWorkflowId()}`;

        // A patch that gives false with no record makes the body run the operations of a turn from before the upgrade.
        const patch = spyOn(DBOS, "patch").mockResolvedValue(false);
        let turnId: string;
        try {
            turnId = await startTurn(threadId);
            await pausedWorkOf(turnId);
        } finally {
            patch.mockRestore();
        }
        const handle = await recoverAtCrashPoint(turnId, () => true, { ended: executionLeft(turnId, 15_000) });

        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        await handle.getResult();

        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const steps = (await DBOS.listWorkflowSteps(turnId)) ?? [];
        expect(steps.filter((step) => step.name.endsWith(".model.partial"))).toEqual([]);
        const assistants = (await transcriptOf(threadId)).filter((message) => message.role === "assistant");
        expect(assistants).toHaveLength(1);
        expect(textPartsOf(assistants[0])).toContain("answer.");
    }, 30_000);

    it("gives a read during a recovery the superseded text and then the text of the second execution", async () => {
        credentialAfterRestart = makeLocalAuth();
        const secondMayStream = gate();
        provider = plannedModel([
            { deltas: ["Half of the "], end: "hang" },
            { before: () => secondMayStream.opened, deltas: ["The whole reply."], end: "finish" },
        ]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await readUntil(turnId, (frame) => frame.type === "text-delta");
        const ended = executionLeft(turnId);
        const handle = await recoverAtCrashPoint(turnId, () => true, { ended });

        // The second execution waits before its first output until the read gave the half text of the first.
        const frames: ChatFrame[] = [];
        for await (const frame of turns.read(turnId)) {
            frames.push(frame);
            if (frame.type === "text-delta") secondMayStream.open();
        }
        await handle.getResult();

        expect(frames.filter((frame) => frame.type === "text-delta" || frame.type === "text-superseded")).toMatchObject([
            { type: "text-delta", text: "Half of the " },
            { type: "text-superseded", length: "Half of the ".length },
            { type: "text-delta", text: "The whole reply." },
        ]);
        expect(textPartsOf(foldedAssistantOf(frames))).toBe("The whole reply.");
        expect(textPartsOf((await transcriptOf(threadId)).find((message) => message.role === "assistant"))).toBe("The whole reply.");
    }, 30_000);

    it("continues on the model of the host a turn whose stored prepare result holds no model", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        const PINNED = "claude-opus-5";
        const pinned = scriptedModel([callTools(toolCall("c1", "crash_after", {}))], { modelId: PINNED });
        const host = scriptedModel([reply([text("on the model of the host")])]);
        provider = {
            ...host.provider,
            withModel: (modelId) => {
                if (modelId !== PINNED) throw new Error(`the test provider has no model ${modelId}`);
                return pinned.provider;
            },
        };
        const threadId = `thread-${rig.nextWorkflowId()}`;
        (await createThreadStore(rig.pool).createThread({ userId: "user-1", threadId, analysisId: ANALYSIS }))._unsafeUnwrap();
        (await createThreadStore(rig.pool).setModel(threadId, PINNED))._unsafeUnwrap();

        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        // A turn that started on a harness before the pin of the model recorded its prepare step with no `model` key.
        const ended = executionLeft(turnId).then(() => dropStoredModel(turnId, PINNED));
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended });
        await handle.getResult();

        expect(pinned.calls).toHaveLength(1);
        expect(host.calls).toHaveLength(1);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        expect(textOf(await readAll(turnId))).toBe("on the model of the host");
    });

    it("pauses a recovered turn with no credential, and a resume with a credential continues it under that credential", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = undefined;
        const scripted = scriptedModel([callTools(toolCall("c1", "crash_after", {})), reply([text("after the resume")])], {
            resolveRequestHeaders: tokenHeaders,
        });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        // The restart loses the live credential of the thread, thus the resume finds none.
        const ended = executionLeft(turnId).then(() => {
            turnCredentials.drop(threadId);
        });
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended });

        const paused = await pausedWorkOf(turnId);
        expect(paused).toMatchObject({ kind: "turn", threadId, waiting: [{ workflowId: turnId, state: "paused", cause: { kind: "credential" } }] });
        const rows = (await queryPausesOfWork(rig.pool, { analysisId: ANALYSIS }, turnId))._unsafeUnwrap();
        expect(rows.map((row) => ({ workflowId: row.workflowId, waiter: row.waiter }))).toEqual([{ workflowId: turnId, waiter: { kind: "turn" } }]);
        expect(scripted.calls).toHaveLength(1);
        expect((await turnRecords(threadId)).map((record) => record.status)).toEqual(["open"]);

        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        await handle.getResult();

        expect(scripted.calls).toHaveLength(2);
        expect(scripted.calls[1]?.headers?.[TOKEN_HEADER]).toBe(SECRET);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        expect(await turns.outcome(turnId)).toMatchObject({ status: "done" });
        const frames = await readAll(turnId);
        expect(textOf(frames)).toContain("after the resume");
        expect(frames.filter((frame) => frame.type === "data-pause").map((frame) => ("data" in frame ? frame.data : frame))).toEqual([
            expect.objectContaining({ state: "paused", cause: { kind: "credential" }, waiter: { kind: "turn" } }),
            expect.objectContaining({ state: "running", waiter: { kind: "turn" }, end: "resume" }),
        ]);
        expect(await work.list(ANALYSIS)).toEqual([]);
        credentialAfterRestart = makeLocalAuth();
    }, 30_000);

    it("pauses a turn whose host refuses its expired credential, and a resume continues it under the new credential", async () => {
        const fresh = "pass-fresh-456";
        const scripted = scriptedModel([reply([text("under the new credential")])], {
            resolveRequestHeaders: (session) =>
                Reflect.get(session.auth, "token") === fresh
                    ? okAsync({ [TOKEN_HEADER]: fresh })
                    : errAsync({ reason: "the passport expired", suspend: false, credential: true }),
        });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);

        expect(await pausedWorkOf(turnId)).toMatchObject({ waiting: [{ workflowId: turnId, state: "paused", cause: { kind: "credential" } }] });
        expect(scripted.calls).toHaveLength(0);
        expect(await work.resume(sessionWithSecret(fresh), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(textOf(await readAll(turnId))).toBe("under the new credential");
        expect(scripted.calls[0]?.headers?.[TOKEN_HEADER]).toBe(fresh);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
    }, 30_000);

    it("refuses a resume of a paused turn by a second person, and the turn goes on under the credential of its own person", async () => {
        const scripted = scriptedModel([{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }, reply([text("for its own person")])], {
            resolveRequestHeaders: tokenHeaders,
        });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await pausedWorkOf(turnId);
        expect(await work.resume(secondPerson(), turnId)).toEqual({
            kind: "refused",
            cause: "other_person",
            userId: "user-1",
            reason: "only the person who started the work resumes it",
        });

        expect(turnCredentials.of({ threadId, turnId })).toMatchObject({ token: SECRET });
        expect(turnCredentials.identityOf(threadId)).toEqual({ user: "user-1", org: "org-1" });
        expect(await messagesTo(turnId)).toBe(0);
        expect(await pausedWorkOf(turnId)).toMatchObject({ waiting: [{ workflowId: turnId, state: "paused" }] });

        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await messagesTo(turnId)).toBe(1);
        expect(textOf(await readAll(turnId))).toBe("for its own person");
        expect(scripted.calls.map((call) => call.headers?.[TOKEN_HEADER])).toEqual([SECRET, SECRET]);
    }, 30_000);

    it("stops a paused turn through the work surface, and the turn leaves the active work", async () => {
        const scripted = scriptedModel([{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const stopping = createWork({
            get pool() {
                return rig.pool;
            },
            ...WORK_DEPS,
            stopTurn: (turnId) => turns.stop(turnId),
        });

        const turnId = await startTurn(threadId);
        await pausedWorkOf(turnId);
        expect(await stopping.stop(sessionWithSecret(), turnId)).toMatchObject({ kind: "stopped", work: { workId: turnId, kind: "turn", threadId } });
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(await turnRecords(threadId)).toEqual([{ status: "aborted", reason: null }]);
        expect(await stopping.list(ANALYSIS)).toEqual([]);
    }, 30_000);

    it("stores the pause part of a turn that paused and resumed, with the end of the wait", async () => {
        const scripted = scriptedModel([{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }, reply([text("after the resume")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await pausedWorkOf(turnId);
        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        await DBOS.retrieveWorkflow(turnId).getResult();

        const assistant = (await transcriptOf(threadId)).filter((message) => message.role === "assistant");
        expect(assistant).toHaveLength(1);
        const pauses = assistant[0]?.parts.filter((part) => part.type === "data-pause");
        expect(pauses).toEqual([
            {
                type: "data-pause",
                id: turnId,
                workId: turnId,
                workKind: "turn",
                waiter: { kind: "turn" },
                state: "running",
                cause: { kind: "host", reason: "payment_required" },
                pausedAt: ANY_STRING,
                endedAt: ANY_STRING,
                end: "resume",
            },
        ]);
    }, 30_000);

    it("stores the pause part of a turn that failed after a resume, with the end of the wait", async () => {
        const scripted = scriptedModel([
            { fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) },
            { fail: Object.assign(new Error("HTTP 400"), { statusCode: 400 }) },
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await pausedWorkOf(turnId);
        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect((await turnRecords(threadId)).map((record) => record.status)).toEqual(["failed"]);
        const pauses = (await transcriptOf(threadId)).flatMap((message) => message.parts.filter((part) => part.type === "data-pause"));
        expect(pauses).toMatchObject([
            {
                type: "data-pause",
                id: turnId,
                state: "running",
                cause: { kind: "host", reason: "payment_required" },
                pausedAt: ANY_STRING,
                endedAt: ANY_STRING,
                end: "resume",
            },
        ]);
    }, 30_000);

    it("waits in retrying with the cause outage when Bun refuses the connection to the model", async () => {
        const refused = new APICallError({
            message: "Cannot connect to API: Unable to connect. Is the computer able to access the url?",
            url: "http://127.0.0.1:8181/v1/messages",
            requestBodyValues: {},
            isRetryable: true,
            cause: Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" }),
        });
        const scripted = scriptedModel([{ fail: refused }, { fail: refused }], { maxRetries: 1 });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);

        expect(await pausedWorkOf(turnId)).toMatchObject({ waiting: [{ workflowId: turnId, state: "retrying", cause: { kind: "outage" } }] });
        expect(scripted.calls).toHaveLength(2);
        await turns.stop(turnId);
        await DBOS.retrieveWorkflow(turnId).getResult();
        expect(await turnRecords(threadId)).toEqual([{ status: "aborted", reason: null }]);
    }, 30_000);

    it("gives each reader the retry parts of a model request, and stores none of them", async () => {
        const unavailable = () =>
            new APICallError({
                message: "HTTP 503",
                url: "https://models.example/v1/messages",
                requestBodyValues: {},
                statusCode: 503,
                responseHeaders: { "retry-after-ms": "10" },
            });
        const gate = () => {
            let open = () => {};
            const opened = new Promise<void>((resolve) => (open = resolve));
            return { opened, open };
        };
        // A gate that never opens ends the wait, thus a missing retry part fails an assertion and does not hang the file.
        const held = async (...gates: { opened: Promise<void> }[]): Promise<void> => {
            await Promise.race([Promise.all(gates.map((candidate) => candidate.opened)), Bun.sleep(5_000)]);
        };
        const firstHasFrame = gate();
        const secondHasFrame = gate();
        const firstHasRetry2 = gate();
        const secondHasRetry2 = gate();
        provider = scriptedModel(
            [
                async () => {
                    await held(firstHasFrame);
                    return { fail: unavailable() };
                },
                async () => {
                    await held(secondHasFrame);
                    return { fail: unavailable() };
                },
                async () => {
                    await held(firstHasRetry2, secondHasRetry2);
                    return reply([text("back")]);
                },
            ],
            { maxRetries: 2 },
        ).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const retriesSeen = (frames: readonly ChatFrame[]) => frames.filter((frame) => frame.type === "data-model-retry").length;
        const readerOf = async (turnId: string, onFrame: (frames: readonly ChatFrame[]) => void): Promise<ChatFrame[]> => {
            const frames: ChatFrame[] = [];
            for await (const frame of turns.read(turnId)) {
                frames.push(frame);
                onFrame(frames);
            }
            return frames;
        };

        const turnId = await startTurn(threadId);
        let second: Promise<ChatFrame[]> | undefined;
        const first = readerOf(turnId, (frames) => {
            firstHasFrame.open();
            if (retriesSeen(frames) >= 1 && second === undefined) {
                second = readerOf(turnId, (secondFrames) => {
                    secondHasFrame.open();
                    if (retriesSeen(secondFrames) >= 2) secondHasRetry2.open();
                });
            }
            if (retriesSeen(frames) >= 2) firstHasRetry2.open();
        });
        const firstFrames = await first;
        const secondFrames = (await second) ?? [];

        const retryParts = (frames: readonly ChatFrame[]) =>
            frames.filter((frame) => frame.type === "data-model-retry").map((frame) => ("data" in frame ? frame.data : frame));
        for (const frames of [firstFrames, secondFrames]) {
            const parts = retryParts(frames);
            expect(parts).toMatchObject([
                { attempt: 1, maxRetries: 2, status: 503 },
                { attempt: 2, maxRetries: 2, status: 503 },
            ]);
            const ids = parts.map((part) => z.object({ id: z.string().min(1) }).parse(part).id);
            expect(ids[1]).toBe(ids[0]);
            expect(textOf(frames)).toBe("back");
        }
        const stored = await transcriptOf(threadId);
        expect(stored.flatMap((message) => message.parts.filter((part) => part.type === "data-model-retry"))).toEqual([]);
    }, 30_000);

    it("shows a turn whose build meets an outage as retrying, and a stop closes it and frees its thread", async () => {
        provider = scriptedModel([reply([text("the next turn")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        catalogService.down = true;
        let turnId: string;
        try {
            turnId = await startTurn(threadId);
            expect(await pausedWorkOf(turnId)).toMatchObject({
                waiting: [{ workflowId: turnId, state: "retrying", cause: { kind: "host", reason: "service_unavailable" } }],
            });
            await turns.stop(turnId);
            // The workflow is CANCELLED before the stop closes its records, and the body leaves after that close.
            await executionLeft(turnId);
        } finally {
            catalogService.down = false;
        }

        // The turn never took its message, thus the stop withdraws it and leaves no record. A reader of the turn ends.
        expect(await turnRecords(threadId)).toEqual([]);
        await readAll(turnId);
        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("CANCELLED");
        const items = await rig.pool.query("SELECT state, withdrawn_cause FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        expect(items.rows).toEqual([{ state: "withdrawn", withdrawn_cause: "stop" }]);
        expect(await work.list(ANALYSIS)).toEqual([]);
        await DBOS.retrieveWorkflow(await startTurn(threadId)).getResult();
        expect((await turnRecords(threadId)).at(-1)).toEqual({ status: "done", reason: null });
    }, 30_000);

    it("shows a recovered turn that waits out an outage as active with no wait, and a stop closes it and frees its thread", async () => {
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([callTools(toolCall("c1", "crash_after", {})), reply([text("the next turn")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        catalogService.down = true;
        catalogService.failures = 0;
        try {
            await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
            await waitUntil(() => catalogService.failures > 0);

            expect(await work.list(ANALYSIS)).toMatchObject([{ workId: turnId, kind: "turn", waiting: [] }]);
            await turns.stop(turnId);
            // The workflow is CANCELLED before the stop closes its records, and the body leaves after that close.
            await executionLeft(turnId);
        } finally {
            catalogService.down = false;
        }

        expect(await turnRecords(threadId)).toEqual([{ status: "aborted", reason: null }]);
        await readAll(turnId);
        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("CANCELLED");
        expect(await work.list(ANALYSIS)).toEqual([]);
        await DBOS.retrieveWorkflow(await startTurn(threadId)).getResult();
        expect((await turnRecords(threadId)).at(-1)).toEqual({ status: "done", reason: null });
    }, 30_000);

    // The host gives the id of the turn to the stop, and the ids of an earlier release hold free text.
    for (const { form, turn, other } of [
        { form: "a percent sign", turn: "%", other: "a" },
        { form: "an underscore", turn: "_", other: "a" },
        { form: "a backslash", turn: "\\", other: "a" },
        { form: "the start of the id of another turn", turn: "a", other: "a-b" },
    ]) {
        it(`cancels the waiting child of a stopped turn, and no other workflow, when the id of the turn holds ${form}`, async () => {
            const thread = randomUUID();
            const turnId = `notify-${thread}-${turn}`;
            const foreign = `notify-${thread}-${other}`;
            for (const workflowID of [turnId, foreign]) await DBOS.startWorkflow(turnWithQueuedChild, { workflowID })();
            const stateOf = async (id: string): Promise<string | undefined> => (await DBOS.getWorkflowStatus(id))?.status;
            await waitUntilAsync(async () => (await stateOf(`${turnId}-s1`)) === "ENQUEUED" && (await stateOf(`${foreign}-s1`)) === "ENQUEUED");

            await turns.stop(turnId);

            const states = await Promise.all([turnId, `${turnId}-s1`, foreign, `${foreign}-s1`].map(stateOf));
            await DBOS.cancelWorkflow(foreign, { cancelChildren: true });
            expect(states).toEqual(["CANCELLED", "CANCELLED", "PENDING", "ENQUEUED"]);
        }, 30_000);
    }

    it("closes a paused turn as aborted on a stop, and frees its thread", async () => {
        const scripted = scriptedModel([{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        expect(await pausedWorkOf(turnId)).toMatchObject({ waiting: [{ cause: { kind: "host", reason: "payment_required" } }] });
        await turns.stop(turnId);
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(await turnRecords(threadId)).toEqual([{ status: "aborted", reason: null }]);
        expect(await work.list(ANALYSIS)).toEqual([]);
        const stopped = (await transcriptOf(threadId)).filter((message) => message.role === "assistant");
        expect(stopped).toMatchObject([
            {
                interrupted: true,
                parts: [
                    {
                        type: "data-pause",
                        id: turnId,
                        state: "running",
                        cause: { kind: "host", reason: "payment_required" },
                        pausedAt: ANY_STRING,
                        endedAt: ANY_STRING,
                        end: "abort",
                    },
                ],
            },
        ]);
        const next = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "again" });
        expect(next.kind).toBe("started");
        if (next.kind === "started") {
            await turns.stop(next.turnId);
            await DBOS.retrieveWorkflow(next.turnId).getResult();
        }
    });

    it("records the person of the turn on the claim, and clears the claim at the end", async () => {
        let hung = false;
        provider = scriptedModel([hanging(() => (hung = true)), hanging(() => {})]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const claimOf = async () =>
            (
                await rig.pool.query<{ user_id: string | null; active_turn_id: string | null; active_turn_user_id: string | null }>(
                    "SELECT user_id, active_turn_id, active_turn_user_id FROM cortex_analysis_threads WHERE thread_id = $1",
                    [threadId],
                )
            ).rows[0];

        const first = await startTurn(threadId);
        await waitUntil(() => hung);
        expect(await claimOf()).toEqual({ user_id: "user-1", active_turn_id: first, active_turn_user_id: "user-1" });
        await turns.stop(first);
        await DBOS.retrieveWorkflow(first).getResult();
        expect(await claimOf()).toEqual({ user_id: "user-1", active_turn_id: null, active_turn_user_id: null });

        const second = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "again" });
        if (second.kind !== "started") throw new Error(`the turn did not start: ${second.kind}`);
        expect(await claimOf()).toEqual({ user_id: "user-1", active_turn_id: second.turnId, active_turn_user_id: "user-1" });
        await turns.stop(second.turnId);
        await DBOS.retrieveWorkflow(second.turnId).getResult();
    });

    it("refuses a message of a person who is not the owner, and the running turn takes nothing", async () => {
        let hung = false;
        provider = scriptedModel([hanging(() => (hung = true))]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const first = await startTurn(threadId);
        await waitUntil(() => hung);

        const other = await turns.open(
            { ...sessionWithSecret(), identity: { user: "user-2", org: "org-1" } },
            { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "from another person" },
        );

        expect(other).toEqual({ kind: "not_thread_owner" });
        const items = await rig.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        expect(items.rows[0]?.n).toBe(1);
        await turns.stop(first);
        await DBOS.retrieveWorkflow(first).getResult();
    });

    it("writes the user of the turn on the row of a paused turn", async () => {
        provider = scriptedModel([{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await pausedWorkOf(turnId);

        expect((await queryPausesOfWork(rig.pool, { analysisId: ANALYSIS }, turnId))._unsafeUnwrap().map((row) => row.userId)).toEqual(["user-1"]);
        await turns.stop(turnId);
        await DBOS.retrieveWorkflow(turnId).getResult();
    });

    it("queues a second message on a thread with a turn that runs, and a stop closes the first turn as aborted", async () => {
        let hung = false;
        provider = scriptedModel([hanging(() => (hung = true))]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const first = await startTurn(threadId);
        await waitUntil(() => hung);
        const second = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "again" });
        await turns.stop(first);
        await DBOS.retrieveWorkflow(first).getResult();

        expect(second).toMatchObject({ kind: "queued", turnId: first });
        expect(await turnRecords(threadId)).toEqual([{ status: "aborted", reason: null }]);
        expect((await readAll(first)).at(-1)?.type).toBe("finish");
    });

    it("gives the turn that a stop starts for a queued message the origin user, in its record, its first frame, and its start event", async () => {
        gateRunning = false;
        provider = scriptedModel([callTools(toolCall("sg1", "gate", {})), reply([text("The queued message has its answer.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            const first = await startTurn(threadId, "the first question");
            // The gate is inline, thus the queued message stays new until the next boundary, and the stop comes first.
            await waitUntil(() => gateRunning);
            const messageId = randomUUID();
            await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId, threadId, userInput: "the queued question" });
            await turns.stop(first);
            openGate();
            await DBOS.retrieveWorkflow(first).getResult();
            const next = wakeTurnIdOf(messageId);
            await waitUntilAsync(async () => (await DBOS.getWorkflowStatus(next)) !== null);
            await DBOS.retrieveWorkflow(next).getResult();
            await waitUntil(() => reader.events().some(endedOf(next)));

            const { rows } = await rig.pool.query<{ origin: string | null }>("SELECT origin FROM cortex_thread_turns WHERE turn_id = $1", [next]);
            expect(rows).toEqual([{ origin: "user" }]);
            expect((await readAll(next))[0]).toMatchObject({ type: "message-start", role: "user", messageId, origin: "user" });
            expect(reader.events().find((event) => event.type === "turn-started" && event.turnId === next)).toMatchObject({ origin: "user" });
            expect(startedTurns.filter((turn) => turn.turnId === next).map((turn) => turn.origin)).toEqual(["user"]);
            // A reload shows the queued message one time, the same as the live view.
            const stored = await transcriptOf(threadId);
            expect(stored.filter((message) => message.role === "user" && textPartsOf(message) === "the queued question")).toHaveLength(1);
            expect(rowsOfModel((await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap())).toEqual([
                "user:the first question",
                "user:the queued question",
            ]);
        } finally {
            await reader.stop();
        }
    }, 30_000);

    it("makes a resend of an open with the same message id a no-op with the same result, and a queued open names its item", async () => {
        let hung = false;
        provider = scriptedModel([hanging(() => (hung = true))]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const open = (messageId: string, userInput: string) => turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId, threadId, userInput });

        const started = await open("m-1", "compare the groups");
        await waitUntil(() => hung);
        const resent = await open("m-1", "compare the groups");
        const queued = await open("m-2", "and the batch effect");
        const queuedAgain = await open("m-2", "and the batch effect");

        expect(started).toMatchObject({ kind: "started", itemId: "m-1" });
        if (started.kind !== "started") throw new Error("the turn did not start");
        expect(resent).toMatchObject({ kind: "started", turnId: started.turnId, itemId: "m-1" });
        expect(queued).toEqual({ kind: "queued", turnId: started.turnId, itemId: "m-2" });
        expect(queuedAgain).toEqual(queued);
        const { rows } = await rig.pool.query<{ item_id: string }>("SELECT item_id FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY item_id", [threadId]);
        expect(rows.map((row) => row.item_id)).toEqual(["m-1", "m-2"]);
        // The same id with a different text, or on a different thread, names a different message.
        expect(await open("m-2", "a different question")).toEqual({ kind: "message_id_in_use" });
        const otherThread = `thread-${rig.nextWorkflowId()}`;
        expect(
            await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: "m-1", threadId: otherThread, userInput: "compare the groups" }),
        ).toEqual({ kind: "message_id_in_use" });
        await turns.stop(started.turnId);
        await DBOS.retrieveWorkflow(started.turnId).getResult();
    });
});

/** A model whose request n streams the parts that the handler n gives. */
function controlledModel(handlers: readonly ((call: LanguageModelV4CallOptions) => AsyncGenerator<LanguageModelV4StreamPart>)[]): {
    readonly provider: ChatProvider;
    readonly calls: LanguageModelV4CallOptions[];
} {
    const calls: LanguageModelV4CallOptions[] = [];
    const model = new MockLanguageModelV4({
        doStream: (call) => {
            const handler = handlers[calls.length];
            calls.push(call);
            if (handler === undefined) throw new Error(`the model has no handler ${calls.length - 1}`);
            const parts = handler(call);
            return Promise.resolve({
                stream: new ReadableStream<LanguageModelV4StreamPart>({
                    async pull(controller) {
                        const next = await parts.next();
                        if (next.done) controller.close();
                        else controller.enqueue(next.value);
                    },
                    cancel: async () => {
                        await parts.return(undefined);
                    },
                }),
            });
        },
    });
    return { provider: createAiSdkProvider({ model, maxRetries: 0 }), calls };
}

const FINISH_PART: LanguageModelV4StreamPart = {
    type: "finish",
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
        inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: undefined, reasoning: undefined },
    },
};

async function* textParts(value: string): AsyncGenerator<LanguageModelV4StreamPart> {
    await Promise.resolve();
    yield { type: "stream-start", warnings: [] };
    yield { type: "text-start", id: "t" };
    yield { type: "text-delta", id: "t", delta: value };
    yield { type: "text-end", id: "t" };
    yield FINISH_PART;
}

/** The texts of the messages of a request after its system prompt, with the type of each part that is no text. */
function promptTexts(call: LanguageModelV4CallOptions | undefined): string[] {
    return (call?.prompt ?? []).flatMap((message) =>
        message.role === "system" ? [] : [`${message.role}:${message.content.map((part) => (part.type === "text" ? part.text : part.type)).join("")}`],
    );
}

/** The fold of the frames of a turn, as a client folds them: each assistant `message-start` names the next message. */
function foldFrames(frames: readonly ChatFrame[]): ChatMessage[] {
    let messages: ChatMessage[] = [];
    let assistantId = "assistant-before-start";
    for (const frame of frames) {
        const applied = applyChatFrame(messages, frame, assistantId);
        messages = applied.messages;
        assistantId = applied.assistantId;
    }
    return messages;
}

const shapeOf = (messages: readonly ChatMessage[]): string[][] => messages.map((message) => [message.role, partOrderOf(message).join("|")]);

describe("the inbox of a chat turn workflow", () => {
    it("queues a message during a tool call, and the next request holds it after the tool result", async () => {
        const scripted = scriptedModel([callTools(toolCall("g1", "gate", {})), reply([text("Both answered.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "compare the groups");
        await waitUntil(() => gateRunning);
        const queued = await turns.open(sessionWithSecret(), {
            analysisId: ANALYSIS,
            messageId: randomUUID(),
            threadId,
            userInput: "also the batch effect",
            author: "bob",
        });
        expect(queued).toMatchObject({ kind: "queued", turnId });
        if (queued.kind !== "queued") throw new Error("the message was not queued");
        openGate();
        const frames = await readAll(turnId);

        expect(promptTexts(scripted.calls[1]).slice(-2)).toEqual(["tool:tool-result", "user:also the batch effect"]);
        expect(frames[0]).toMatchObject({ type: "message-start", role: "user", origin: "user" });
        const later = frames.findIndex((frame) => frame.type === "message-start" && frame.role === "user" && frame.messageId === queued.itemId);
        const answer = frames.findIndex((frame) => frame.type === "text-delta");
        expect(later).toBeGreaterThan(0);
        expect(later).toBeLessThan(answer);
        expect(frames[later]).toMatchObject({ author: "bob", text: "also the batch effect" });
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);

        const live = foldFrames(frames);
        expect(shapeOf(live)).toEqual([
            ["user", "compare the groups"],
            ["assistant", "tool-call"],
            ["user", "also the batch effect"],
            ["assistant", "Both answered."],
        ]);
        const stored = await transcriptOf(threadId);
        expect(shapeOf(stored)).toEqual(shapeOf(live));
        expect(stored.map((message) => message.id).slice(1)).toEqual(live.map((message) => message.id).slice(1));
        expect(stored[2]?.author).toBe("bob");
        const { rows } = await rig.pool.query<{ state: string }>("SELECT state FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        expect(rows.map((row) => row.state)).toEqual(["taken", "taken"]);
        expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });
    });

    it("replays the same takes after a crash, and a message of the crash gets one more run of the loop", async () => {
        parkedWrite = false;
        const scripted = scriptedModel([
            callTools(toolCall("g1", "gate", {})),
            () => {
                // The next write of the turn is the round of this reply, and the host stops before it lands.
                parkNextWrite = true;
                return reply([text("Both answered.")]);
            },
            reply([text("The third one too.")]),
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "compare the groups");
        await waitUntil(() => gateRunning);
        expect(
            (await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "also the batch effect" })).kind,
        ).toBe("queued");
        openGate();
        await waitUntil(() => parkedWrite);
        expect(
            (await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and a third question" })).kind,
        ).toBe("queued");
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        await handle.getResult();

        expect(scripted.calls).toHaveLength(3);
        expect(promptTexts(scripted.calls[1]).slice(-2)).toEqual(["tool:tool-result", "user:also the batch effect"]);
        expect(promptTexts(scripted.calls[2]).slice(-2)).toEqual(["assistant:Both answered.", "user:and a third question"]);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const stored = await transcriptOf(threadId);
        expect(shapeOf(stored)).toEqual([
            ["user", "compare the groups"],
            ["assistant", "tool-call"],
            ["user", "also the batch effect"],
            ["assistant", "Both answered."],
            ["user", "and a third question"],
            ["assistant", "The third one too."],
        ]);
        expect(shapeOf(foldFrames(await readAll(turnId)))).toEqual(shapeOf(stored));
        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        expect(rows[0]?.active_turn_id).toBeNull();
    });

    it("sends one more request for a message that arrives after the first token of the final text", async () => {
        let streamedFirst = false;
        let finishFirst: () => void = () => undefined;
        const controlled = controlledModel([
            async function* () {
                yield { type: "stream-start", warnings: [] };
                yield { type: "text-start", id: "t" };
                yield { type: "text-delta", id: "t", delta: "First answer. " };
                streamedFirst = true;
                await new Promise<void>((resolve) => (finishFirst = resolve));
                yield { type: "text-end", id: "t" };
                yield FINISH_PART;
            },
            () => textParts("Second answer."),
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => streamedFirst);
        expect((await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "second question" })).kind).toBe(
            "queued",
        );
        finishFirst();
        const frames = await readAll(turnId);

        expect(controlled.calls).toHaveLength(2);
        expect(promptTexts(controlled.calls[1]).slice(-2)).toEqual(["assistant:First answer. ", "user:second question"]);
        expect(textOf(frames)).toBe("First answer. Second answer.");
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        expect(shapeOf(await transcriptOf(threadId))).toEqual(shapeOf(foldFrames(frames)));
    });

    it("ends the promote with the preempt, thus a call of the restarted reply runs to its end in the turn", async () => {
        let waitingFirst = false;
        const controlled = controlledModel([
            async function* (call) {
                yield { type: "stream-start", warnings: [] };
                waitingFirst = true;
                await new Promise<void>((resolve) => call.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
            },
            async function* () {
                await Promise.resolve();
                yield { type: "stream-start", warnings: [] };
                yield { type: "tool-call", toolCallId: "z1", toolName: "slow_lookup", input: JSON.stringify({ gene: "ALK" }) };
                yield { ...FINISH_PART, finishReason: { unified: "tool-calls", raw: "tool_use" } };
            },
            () => textParts("ALK has 1284 variants."),
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => waitingFirst);
        expect((await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "look up ALK too" })).kind).toBe(
            "queued",
        );
        await waitUntil(() => lookupStarted.has("z1"));
        lookupGates.get("z1")?.();
        const frames = await readAll(turnId);

        expect(frames.flatMap((frame) => (frame.type === "tool-finished" && frame.toolUseId === "z1" ? [frame.outcome] : []))).toEqual(["ok"]);
        expect(await callRows(threadId)).toEqual([]);
        expect(controlled.calls).toHaveLength(3);
    });

    it("preempts a request with no abort of a tool call or of the turn", async () => {
        probe.signal = undefined;
        let waitingSecond = false;
        const controlled = controlledModel([
            async function* () {
                await Promise.resolve();
                yield { type: "stream-start", warnings: [] };
                yield { type: "tool-call", toolCallId: "p1", toolName: "signal_probe", input: "{}" };
                yield { ...FINISH_PART, finishReason: { unified: "tool-calls", raw: "tool_use" } };
            },
            async function* (call) {
                yield { type: "stream-start", warnings: [] };
                waitingSecond = true;
                await new Promise<void>((resolve) => call.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
            },
            () => textParts("Answered after the preempt."),
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => waitingSecond);
        expect(
            (await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "a fact for the request" })).kind,
        ).toBe("queued");
        expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });

        expect(controlled.calls).toHaveLength(3);
        expect(controlled.calls[1]?.abortSignal?.aborted).toBe(true);
        expect(probedSignal()?.aborted).toBe(false);
        expect(controlled.calls[2]?.abortSignal?.aborted).toBe(false);
        expect(promptTexts(controlled.calls[2]).at(-1)).toBe("user:a fact for the request");
        const steps = (await DBOS.listWorkflowSteps(turnId)) ?? [];
        expect(steps.filter((step) => step.name === "conversation-agent.model")).toHaveLength(2);
    });

    it.each([
        ["a file that the person cannot read", { kind: "table", source: { path: "/project/drive-1/de.csv" }, table: { search: "ISG15" } }, false],
        ["a run", { kind: "run", runId: "run-7f3a" }, true],
    ])("a message during a request brings its view of %s through the access check", async (_name, view, isShown) => {
        let isWaiting = false;
        const controlled = controlledModel([
            async function* (call) {
                yield { type: "stream-start", warnings: [] };
                isWaiting = true;
                await new Promise<void>((resolve) => call.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
            },
            () => textParts("I see it."),
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const reference = ViewTurnReferenceSchema.parse({
            kind: "view",
            version: 1,
            active: { tab: "tab-1", view },
            screen: { theme: "light", width: 900, height: 600 },
        });

        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => isWaiting);
        const message = { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and this one?", references: [reference] };
        expect((await turns.open(sessionWithSecret(), message)).kind).toBe("queued");
        expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });

        expect(promptTexts(controlled.calls[1]).slice(-2)).toEqual(["user:and this one?", `user:${isShown ? formatOpenView(reference) : WITHHELD_VIEW}`]);
    });

    it("gives a tool the message that preempted its request", async () => {
        let isWaiting = false;
        const controlled = controlledModel([
            async function* (call) {
                yield { type: "stream-start", warnings: [] };
                isWaiting = true;
                await new Promise<void>((resolve) => call.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
            },
            async function* () {
                await Promise.resolve();
                yield { type: "stream-start", warnings: [] };
                yield { type: "tool-call", toolCallId: "m1", toolName: "signal_probe", input: "{}" };
                yield { ...FINISH_PART, finishReason: { unified: "tool-calls", raw: "tool_use" } };
            },
            () => textParts("Done."),
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => isWaiting);
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "color this by process" });
        expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });

        expect(probedMessages()?.at(-1)).toMatchObject({ role: "user", content: "color this by process" });
        expect(probedMessages()?.filter(({ content }) => content === "color this by process")).toHaveLength(1);
    });

    it("preempts a request before its first token, records one model call, and a replay sends no request", async () => {
        let waitingFirst = false;
        parkedWrite = false;
        const controlled = controlledModel([
            async function* (call) {
                yield { type: "stream-start", warnings: [] };
                waitingFirst = true;
                await new Promise<void>((resolve) => call.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
            },
            async function* () {
                // The next write of the turn is its close, and the host stops before it lands.
                parkNextWrite = true;
                yield* textParts("Both are covered.");
            },
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => waitingFirst);
        const queued = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and the second one" });
        if (queued.kind !== "queued") throw new Error(`the message was not queued: ${queued.kind}`);
        await waitUntil(() => parkedWrite);
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        await handle.getResult();

        expect(controlled.calls).toHaveLength(2);
        expect(promptTexts(controlled.calls[1]).at(-1)).toBe("user:and the second one");
        const steps = (await DBOS.listWorkflowSteps(turnId)) ?? [];
        expect(steps.filter((step) => step.name === "conversation-agent.model")).toHaveLength(1);
        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("SUCCESS");
        const stored = await transcriptOf(threadId);
        expect(shapeOf(stored)).toEqual([
            ["user", "first question"],
            ["user", "and the second one"],
            ["assistant", "Both are covered."],
        ]);
        const frames = await readAll(turnId);
        const later = frames.findIndex((frame) => frame.type === "message-start" && frame.role === "user" && frame.messageId === queued.itemId);
        expect(later).toBeGreaterThan(0);
        expect(later).toBeLessThan(frames.findIndex((frame) => frame.type === "text-delta"));
        expect(shapeOf(foldFrames(frames))).toEqual(shapeOf(stored));
    });
});

type CallRowState = { call_id: string; short_id: string; state: string; incarnation: string };
async function callRows(threadId: string): Promise<CallRowState[]> {
    const { rows } = await rig.pool.query<CallRowState>(
        "SELECT call_id, short_id, state, incarnation FROM cortex_background_calls WHERE thread_id = $1 ORDER BY call_id",
        [threadId],
    );
    return rows;
}

type ItemRow = { item_id: string; kind: string; wake: boolean; state: string; payload: Record<string, unknown> };
async function itemsOf(threadId: string, kind: string): Promise<ItemRow[]> {
    const { rows } = await rig.pool.query<ItemRow>(
        "SELECT item_id, kind, wake, state, payload FROM cortex_inbox_items WHERE thread_id = $1 AND kind = $2 ORDER BY item_id",
        [threadId, kind],
    );
    return rows;
}

async function partsOf(callId: string): Promise<{ seq: number; durable: boolean; id: unknown }[]> {
    const { rows } = await rig.pool.query<{ seq: number; durable: boolean; frame: Record<string, unknown> }>(
        "SELECT seq, durable, frame FROM cortex_call_parts WHERE call_id = $1 ORDER BY seq",
        [callId],
    );
    return rows.map((row) => ({ seq: row.seq, durable: row.durable, id: row.frame.id }));
}

describe("the background calls of a chat turn workflow", () => {
    it("promotes the running calls of a reply in the same step, and the work continues after the turn", async () => {
        lookupRuns = 0;
        const scripted = scriptedModel([
            callTools(toolCall("l1", "slow_lookup", { gene: "BRCA1" }), toolCall("l2", "slow_lookup", { gene: "TP53" })),
            reply([text("Both lookups run in the background.")]),
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "look up the genes");
        // The calls of one reply take the call lock in the order of the reply.
        await waitUntil(() => lookupStarted.has("l1"));
        expect(lookupStarted.has("l2")).toBe(false);
        expect(
            (await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and how long does it take?" })).kind,
        ).toBe("queued");
        const frames = await readAll(turnId);
        expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });

        const rows = await callRows(threadId);
        expect(rows.map((row) => [row.call_id, row.state])).toEqual([
            [`${turnId}:l1`, "running"],
            [`${turnId}:l2`, "running"],
        ]);
        const prompt = promptTexts(scripted.calls[1]);
        expect(prompt.slice(-3).map((line) => line.split(":")[0])).toEqual(["assistant", "tool", "user"]);
        expect(prompt.at(-2)).toBe("tool:tool-resulttool-result");
        expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain(`continues in the background as the call ${rows[0]?.short_id ?? "none"}`);
        expect(frames.flatMap((frame) => (frame.type === "tool-finished" ? [[frame.outcome, frame.backgroundCallId ?? ""]] : []))).toEqual([
            ["backgrounded", `${turnId}:l1`],
            ["backgrounded", `${turnId}:l2`],
        ]);
        // The card of the call before the promote is in the stream of the turn one time, and no part after it is.
        const cards = frames.flatMap((frame) => (frame.type === "data-file-reference" ? [frame.id] : []));
        expect(cards.filter((id) => typeof id === "string" && id.endsWith("-before")).sort()).toEqual(["l1-before", "l2-before"]);
        expect(cards.filter((id) => typeof id === "string" && id.endsWith("-after"))).toEqual([]);

        // The end of the calls wakes the free thread, and the wake turn reads both items.
        const wakeScript = scriptedModel([reply([text("BRCA1 and TP53 have 1284 variants each.")])]);
        provider = wakeScript.provider;
        lookupGates.get("l1")?.();
        lookupGates.get("l2")?.();
        await waitUntilAsync(async () => (await itemsOf(threadId, "call.done")).length === 2);
        expect(lookupRuns).toBe(2);
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["done", "done"]);
        const done = await itemsOf(threadId, "call.done");
        expect(done.map((item) => [item.item_id, item.wake])).toEqual([
            [`call.done:${turnId}:l1`, true],
            [`call.done:${turnId}:l2`, true],
        ]);
        expect(done[0]?.payload).toMatchObject({ tool: "slow_lookup", summary: JSON.stringify({ gene: "BRCA1", variants: 1284 }) });
        expect(await partsOf(`${turnId}:l1`)).toEqual([{ seq: 0, durable: true, id: "l1-after" }]);
        // The act of a call that ended after its turn still names that turn.
        expect([lookupActTurns.get("l1"), lookupActTurns.get("l2")]).toEqual([turnId, turnId]);

        // The display of the thread puts the kept part after the card, and the card takes the state of the row.
        const stored = await transcriptOf(threadId);
        const assistant = stored.find((message) => message.role === "assistant");
        const order = (assistant?.parts ?? []).map((part) =>
            part.type === "tool-call"
                ? `card:${part.toolCallId}:${part.backgroundState ?? ""}`
                : part.type === "data-file-reference"
                  ? `file:${typeof part.id === "string" ? part.id : ""}`
                  : part.type,
        );
        for (const call of ["l1", "l2"]) expect(order[order.indexOf(`card:${call}:done`) + 1]).toBe(`file:${call}-after`);
        expect(order.filter((entry) => entry.startsWith("file:")).sort()).toEqual(["file:l1-after", "file:l1-before", "file:l2-after", "file:l2-before"]);

        const wakes = async (): Promise<string[]> =>
            (await rig.pool.query<{ turn_id: string }>("SELECT turn_id FROM cortex_thread_wakes WHERE thread_id = $1", [threadId])).rows.map(
                (row) => row.turn_id,
            );
        await waitUntilAsync(async () => (await wakes()).length > 0);
        const [wakeTurn] = await wakes();
        // The two calls end at the same time in the background, thus either item can start the wake turn.
        expect([wakeTurnIdOf(`call.done:${turnId}:l1`), wakeTurnIdOf(`call.done:${turnId}:l2`)]).toContain(wakeTurn ?? "");
        await DBOS.retrieveWorkflow(wakeTurn ?? "").getResult();
        await waitUntilAsync(async () => (await itemsOf(threadId, "call.done")).every((item) => item.state === "taken"));
        expect(wakeScript.calls.length).toBeGreaterThan(0);
        expect(JSON.stringify(wakeScript.calls.map((call) => call.prompt))).toContain("1284");
    });

    it("starts a call in the background at the request of the model, with no message of the user", async () => {
        const scripted = scriptedModel([callTools(toolCall("b1", "slow_lookup", { gene: "EGFR", background: true })), reply([text("It runs.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "look up EGFR in the background");
        await readAll(turnId);
        expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });

        const schema = scripted.calls[0]?.tools?.find((tool) => tool.name === "slow_lookup");
        expect(JSON.stringify(schema)).toContain('"background"');
        expect(lookupInputs.get("b1")).toEqual({ gene: "EGFR" });
        const rows = await callRows(threadId);
        expect(rows.map((row) => [row.call_id, row.state])).toEqual([[`${turnId}:b1`, "running"]]);
        expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain(`continues in the background as the call ${rows[0]?.short_id ?? "none"}`);

        provider = scriptedModel([reply([text("EGFR has 1284 variants.")])]).provider;
        lookupGates.get("b1")?.();
        await waitUntilAsync(async () => (await itemsOf(threadId, "call.done")).length === 1);
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["done"]);
    });

    it("reads the channel of a call live, and stops a call through the work surface while a turn stop keeps it", async () => {
        provider = scriptedModel([callTools(toolCall("s1", "slow_lookup", { gene: "MYC" })), reply([text("It runs in the background.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "look up MYC");
        await waitUntil(() => lookupStarted.has("s1"));
        expect(
            (await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile, a question" })).kind,
        ).toBe("queued");
        // The promote lands before the stop: a stop that comes first stops the call with its turn.
        await waitUntilAsync(async () => (await callRows(threadId)).length === 1);
        await turns.stop(turnId);
        await DBOS.retrieveWorkflow(turnId).getResult();
        const callId = `${turnId}:s1`;
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["running"]);

        const listed = (await work.list(ANALYSIS)).find((item) => item.workId === callId);
        expect(listed).toMatchObject({
            kind: "call",
            threadId,
            call: { tool: "slow_lookup", turnId, state: "running", shortId: shortIdOf(callId), kind: "call", actions: ["stop"] },
        });
        // The work list and the background items of the thread give the same descriptor.
        expect((await turns.backgroundOf(threadId)).map((item) => ({ ...item, tool: item.title }))).toEqual(listed?.call === undefined ? [] : [listed.call]);
        expect((await work.list(ANALYSIS)).some((item) => item.workId === turnId)).toBe(false);

        const read = (async () => {
            const got: ChatFrame[] = [];
            for await (const frame of turns.readCall(callId)) got.push(frame);
            return got;
        })();
        expect(await work.stop(sessionWithSecret(), callId)).toMatchObject({ kind: "stopped", work: { kind: "call" } });
        await waitUntilAsync(async () => (await itemsOf(threadId, "call.canceled")).length === 1);
        expect(lookupAborted.has("s1")).toBe(true);
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["canceled"]);
        expect((await itemsOf(threadId, "call.canceled")).map((item) => [item.wake, item.payload.reason])).toEqual([[false, "user"]]);
        expect(await read).toEqual([]);
        expect(await turns.stopCall(callId)).toEqual({ kind: "ended", state: "canceled" });
    });

    it("gives the live frames of a call to a reader of its channel", async () => {
        provider = scriptedModel([callTools(toolCall("r1", "slow_lookup", { gene: "EGFR" })), reply([text("It runs.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "look up EGFR");
        await waitUntil(() => lookupStarted.has("r1"));
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and one more thing" });
        await DBOS.retrieveWorkflow(turnId).getResult();
        const callId = `${turnId}:r1`;
        const read = (async () => {
            const got: ChatFrame[] = [];
            for await (const frame of turns.readCall(callId)) got.push(frame);
            return got;
        })();
        lookupGates.get("r1")?.();
        const frames = await read;
        expect(frames.map((frame) => (frame.type === "data-file-reference" ? frame.id : frame.type))).toEqual(["r1-after"]);
        await wakeTurnEnded(threadId);
    });

    it("marks the call of a dead process as interrupted, the turn replays its placeholder, and the late end writes nothing", async () => {
        lookupRuns = 0;
        parkedWrite = false;
        const scripted = scriptedModel([
            callTools(toolCall("i1", "slow_lookup", { gene: "KRAS" })),
            () => {
                // The next write of the turn is the round of the promote, and the host stops before it lands.
                parkNextWrite = true;
                return reply([text("It runs in the background.")]);
            },
            // The item of the sweep keeps the thread at the close, and the turn reads it.
            reply([text("The lookup stopped with the restart.")]),
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "look up KRAS");
        await waitUntil(() => lookupStarted.has("i1"));
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and a side question" });
        await waitUntil(() => parkedWrite);
        // The process starts again: a sweep of a new incarnation of the same executor finds the call.
        const swept = await sweepInterrupted(rig.pool, { executorId: DBOS.executorID, incarnation: "a-later-incarnation" }, (call) =>
            defaultKindRegistry().itemOf("call.interrupted", {
                threadId: call.threadId,
                source: `call:${call.callId}`,
                payload: { callId: call.callId, shortId: call.shortId, tool: call.tool },
            }),
        );
        expect(
            swept
                ._unsafeUnwrap()
                .filter((call) => call.threadId === threadId)
                .map((call) => call.callId),
        ).toEqual([`${turnId}:i1`]);
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        await handle.getResult();

        expect(lookupRuns).toBe(1);
        expect(scripted.calls).toHaveLength(3);
        expect(promptTexts(scripted.calls[1]).filter((line) => line.startsWith("tool:"))).toHaveLength(1);
        expect(JSON.stringify(scripted.calls[2]?.prompt)).toContain("interrupted]");
        expect((await itemsOf(threadId, "call.interrupted")).map((item) => [item.wake, item.state])).toEqual([[false, "taken"]]);
        lookupGates.get("i1")?.();
        await Bun.sleep(200);
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["interrupted"]);
        expect(await itemsOf(threadId, "call.done")).toEqual([]);
    });
});

/**
 * A turn with the sub-agent calls `a1` and `a2`. A message promotes `a1` while its child waits for `releaseFirst`, and
 * the child of `a2` then waits for its stop.
 */
async function promotedAndWaitingChildren(): Promise<{ threadId: string; turnId: string; opened: ChatTurnStart; releaseFirst: () => void }> {
    let firstWaiting = false;
    let secondWaiting = false;
    let releaseFirst: () => void = () => undefined;
    childProvider = scriptedModel([
        async () => {
            firstWaiting = true;
            await new Promise<void>((resolve) => (releaseFirst = resolve));
            return reply([text("the first report")]);
        },
        (call) => {
            secondWaiting = true;
            return new Promise<ScriptEntry>((resolve) =>
                call.abortSignal?.addEventListener("abort", () => resolve({ fail: call.abortSignal?.reason }), { once: true }),
            );
        },
    ]).provider;
    provider = scriptedModel([callTools(toolCall("a1", "research", { brief: "first" })), callTools(toolCall("a2", "research", { brief: "second" }))]).provider;
    const threadId = `thread-${rig.nextWorkflowId()}`;

    const turnId = await startTurn(threadId, "research two things");
    await waitUntil(() => firstWaiting);
    const opened = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and the second one" });
    await waitUntil(() => secondWaiting);
    return { threadId, turnId, opened, releaseFirst: () => releaseFirst() };
}

describe("the promoted sub-agents of a chat turn workflow", () => {
    it("ends the call of a child that a cancel by id stopped, with no wait for the time limit of the recv", async () => {
        let childWaiting = false;
        let releaseChild: () => void = () => undefined;
        childProvider = scriptedModel([
            async () => {
                childWaiting = true;
                await new Promise<void>((resolve) => (releaseChild = resolve));
                return reply([text("too late")]);
            },
        ]).provider;
        provider = scriptedModel([callTools(toolCall("k1", "research", { brief: "cancel me" })), reply([text("The research was canceled.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "research it");
        await waitUntil(() => childWaiting);
        // An operator cancels the child by its id, not the stop of its turn.
        await DBOS.cancelWorkflow(`${turnId}-k1`);
        releaseChild();

        const ended = await Promise.race([turns.outcome(turnId), Bun.sleep(20_000).then(() => "timed out" as const)]);
        expect(ended).not.toBe("timed out");
        expect(ended === "timed out" ? undefined : ended?.status).toBe("done");
        expect(JSON.stringify((await createThreadHistory(rig.pool).loadRecent(threadId))._unsafeUnwrap())).toContain("The sub-agent was canceled.");
    }, 40_000);

    it("gives the result of a child to a call of a run as one recorded message, with no wait for the result of the workflow", async () => {
        childProvider = scriptedModel([reply([text("a run report")])]).provider;
        provider = scriptedModel([callTools(toolCall("rr1", "research", { brief: "run" })), reply([text("The run is done.")])]).provider;
        const runId = rig.nextWorkflowId("research-run-");

        expect(await (await DBOS.startWorkflow(researchRun, { workflowID: runId })()).getResult()).toBe("The run is done.");

        const steps = (await DBOS.listWorkflowSteps(runId)) ?? [];
        expect(steps.filter((step) => step.name === "DBOS.recv")).toHaveLength(1);
        expect(steps.some((step) => step.name === "DBOS.getResult")).toBe(false);
    });

    it("gives the result of a child to its call as one recorded message, with no poll for it", async () => {
        childProvider = scriptedModel([reply([text("a quick report")])]).provider;
        provider = scriptedModel([callTools(toolCall("q1", "research", { brief: "quick" })), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await DBOS.retrieveWorkflow(turnId).getResult();

        const steps = (await DBOS.listWorkflowSteps(turnId)) ?? [];
        expect(steps.filter((step) => step.name === "DBOS.recv")).toHaveLength(1);
        expect(steps.some((step) => step.name === "DBOS.getResult")).toBe(false);
    });

    it("gives the frames of an ended sub-agent to a read from before the end of its call, and none to a read from after it", async () => {
        childProvider = scriptedModel([callTools(toolCall("k1", "child_park", {})), reply([text("a report")])]).provider;
        provider = scriptedModel([callTools(toolCall("e1", "research", { brief: "short" })), reply([text("Done.")])]).provider;
        const turnId = await startTurn(`thread-${rig.nextWorkflowId()}`);
        await DBOS.retrieveWorkflow(turnId).getResult();
        const callsFrom = async (offset: number): Promise<string[]> => {
            const calls: string[] = [];
            for await (const frame of turns.read(turnId, { offset })) if (frame.type === "tool-started") calls.push(frame.toolUseId);
            return calls;
        };
        let end = -1;
        for await (const frame of turns.read(turnId)) if (frame.type === "tool-finished" && frame.toolUseId === "e1") end = frame.offset;

        expect(end).toBeGreaterThan(0);
        expect(await callsFrom(end)).toEqual(["k1"]);
        expect(await callsFrom(end + 1)).toEqual([]);
    });

    it("promotes a running sub-agent, the turn read ends with the turn, and the child puts its item with its usage", async () => {
        usageRows.length = 0;
        let childWaiting = false;
        let releaseChild: () => void = () => undefined;
        childProvider = scriptedModel([
            async () => {
                childWaiting = true;
                await new Promise<void>((resolve) => (releaseChild = resolve));
                return reply([text("the plan is ready")], "stop", { inputTokens: 50, outputTokens: 5 });
            },
        ]).provider;
        provider = scriptedModel([
            { ...callTools(toolCall("p1", "research", { brief: "plan it" })), usage: { inputTokens: 100, outputTokens: 10 } },
            reply([text("The planner works in the background.")], "stop", { inputTokens: 120, outputTokens: 10 }),
        ]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "plan the analysis");
        await waitUntil(() => childWaiting);
        expect(
            (await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "what does a plan cost?" })).kind,
        ).toBe("queued");
        const frames = await readAll(turnId);
        const end = await DBOS.retrieveWorkflow(turnId).getResult();

        const childId = `${turnId}-p1`;
        expect((await DBOS.getWorkflowStatus(childId))?.status).toBe("PENDING");
        expect(frames.at(-1)?.type).toBe("finish");
        expect(
            frames.flatMap((frame) => (frame.type === "tool-finished" && frame.toolUseId === "p1" ? [[frame.outcome, frame.backgroundCallId]] : [])),
        ).toEqual([["backgrounded", `${turnId}:p1`]]);
        expect(end).toMatchObject({ status: "done", turnUsage: { inputTokens: 220, outputTokens: 20 } });
        expect((await callRows(threadId)).map((row) => [row.call_id, row.state])).toEqual([[`${turnId}:p1`, "running"]]);
        expect((await work.list(ANALYSIS)).find((item) => item.workId === `${turnId}:p1`)).toMatchObject({ kind: "call", call: { tool: "research" } });

        releaseChild();
        await DBOS.retrieveWorkflow(childId).getResult();
        const done = await itemsOf(threadId, "call.done");
        expect(done.map((item) => [item.item_id, item.wake])).toEqual([[`call.done:${turnId}:p1`, true]]);
        expect(done[0]?.payload).toMatchObject({ tool: "research", usage: { inputTokens: 50, outputTokens: 5 } });
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["done"]);
        // The ledger holds each model call one time: the calls of the turn and the call of the child.
        const ledger = usageRows.filter((row) => row.scope.kind === "analysis" && row.scope.threadId === threadId);
        expect(ledger.reduce((sum, row) => sum + (row.usage.inputTokens ?? 0), 0)).toBe(270);
        await wakeTurnEnded(threadId);
    });

    it("cancels a child that is not promoted at the stop of the turn, and keeps a promoted child", async () => {
        const { threadId, turnId, opened, releaseFirst } = await promotedAndWaitingChildren();
        expect(opened.kind).toBe("queued");
        await turns.stop(turnId);
        await DBOS.retrieveWorkflow(turnId).getResult();

        await waitUntilAsync(async () => (await DBOS.getWorkflowStatus(`${turnId}-a2`))?.status === "CANCELLED");
        expect((await DBOS.getWorkflowStatus(`${turnId}-a1`))?.status).toBe("PENDING");
        releaseFirst();
        await DBOS.retrieveWorkflow(`${turnId}-a1`).getResult();
        expect((await itemsOf(threadId, "call.done")).map((item) => item.item_id)).toEqual([`call.done:${turnId}:a1`]);
        await wakeTurnEnded(threadId);
    });

    it("stops a promoted child through its call, and the ledger keeps the rows of its calls", async () => {
        usageRows.length = 0;
        let childWaiting = false;
        childProvider = scriptedModel([
            { ...callTools(toolCall("k1", "child_park", {})), usage: { inputTokens: 30, outputTokens: 3 } },
            (call) => {
                childWaiting = true;
                return new Promise<ScriptEntry>((resolve) =>
                    call.abortSignal?.addEventListener("abort", () => resolve({ fail: call.abortSignal?.reason }), { once: true }),
                );
            },
        ]).provider;
        provider = scriptedModel([callTools(toolCall("s1", "research", { brief: "long" })), reply([text("It runs.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "a long task");
        await waitUntil(() => childWaiting);
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
        await DBOS.retrieveWorkflow(turnId).getResult();
        const callId = `${turnId}:s1`;

        expect(await turns.stopCall(callId)).toEqual({ kind: "stopped" });
        await waitUntilAsync(async () => (await DBOS.getWorkflowStatus(`${turnId}-s1`))?.status === "CANCELLED");
        await executionLeft(`${turnId}-s1`, 15_000);
        expect((await itemsOf(threadId, "call.canceled")).map((item) => [item.wake, item.payload.reason])).toEqual([[false, "user"]]);
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["canceled"]);
        const childRows = usageRows.filter((row) => row.scope.kind === "analysis" && row.scope.threadId === threadId && row.agentId === RESEARCHER);
        expect(childRows.map((row) => row.usage.inputTokens)).toEqual([30]);
    }, 30_000);

    it("stops the turn of a different process, cancels its waiting child, and keeps a promoted child with its own children", async () => {
        const { threadId, turnId, releaseFirst } = await promotedAndWaitingChildren();
        const grandchild = await DBOS.startWorkflow(parkedGrandchild, { workflowID: `${turnId}-a1-g1` })();
        // The host of the turn goes away: its body leaves this process, and the workflow stays PENDING with no host here.
        await DBOS.cancelWorkflow(turnId);
        await executionLeft(turnId, 15_000);
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1", [turnId]);

        await turns.stop(turnId);

        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("CANCELLED");
        await waitUntilAsync(async () => (await DBOS.getWorkflowStatus(`${turnId}-a2`))?.status === "CANCELLED");
        expect((await DBOS.getWorkflowStatus(`${turnId}-a1`))?.status).toBe("PENDING");
        expect((await DBOS.getWorkflowStatus(grandchild.workflowID))?.status).toBe("PENDING");
        await DBOS.cancelWorkflow(grandchild.workflowID);
        releaseFirst();
        await DBOS.retrieveWorkflow(`${turnId}-a1`).getResult();
        expect((await itemsOf(threadId, "call.done")).map((item) => item.item_id)).toEqual([`call.done:${turnId}:a1`]);
        await wakeTurnEnded(threadId);
    }, 30_000);

    it("replays the recorded promote of a call after a crash, and the call sends no second message", async () => {
        parkedWrite = false;
        let childWaiting = false;
        let releaseChild: () => void = () => undefined;
        childProvider = scriptedModel([
            async () => {
                childWaiting = true;
                await new Promise<void>((resolve) => (releaseChild = resolve));
                return reply([text("the plan is ready")]);
            },
        ]).provider;
        const scripted = scriptedModel([
            callTools(toolCall("r1", "research", { brief: "plan it" })),
            () => {
                // The next write of the turn is the round of the promote, and the host stops before it lands.
                parkNextWrite = true;
                return reply([text("The planner works in the background.")]);
            },
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "plan the analysis");
        await waitUntil(() => childWaiting);
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
        await waitUntil(() => parkedWrite);
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        await handle.getResult();

        expect(scripted.calls).toHaveLength(2);
        const [row] = await callRows(threadId);
        const shortId = row?.short_id ?? "absent";
        // The prompt holds the placeholder of the call one time.
        expect(JSON.stringify(scripted.calls[1]?.prompt).split(shortId)).toHaveLength(placeholderText("research", shortId).split(shortId).length);
        const steps = (await DBOS.listWorkflowSteps(turnId)) ?? [];
        expect(steps.filter((step) => step.name === "DBOS.recv")).toHaveLength(1);
        // DBOS keeps a consumed message, thus the topic shows each send of the call.
        const sent = await rig.pool.query<{ kind: string; consumed: boolean }>(
            "SELECT message::jsonb -> 'json' ->> 'kind' AS kind, consumed FROM dbos.notifications WHERE destination_uuid = $1 AND topic = $2",
            [turnId, "call:r1"],
        );
        expect(sent.rows).toEqual([{ kind: "promote", consumed: true }]);
        expect((await callRows(threadId)).map((row) => [row.call_id, row.state])).toEqual([[`${turnId}:r1`, "running"]]);
        releaseChild();
        await DBOS.retrieveWorkflow(`${turnId}-r1`).getResult();
        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["done"]);
        await wakeTurnEnded(threadId);
    }, 30_000);

    it("marks the live row of a child whose workflow ended with no end as interrupted at the sweep", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const ghost = await DBOS.startWorkflow(parkedGrandchild, { workflowID: rig.nextWorkflowId("ghost-") })();
        await DBOS.cancelWorkflow(ghost.workflowID);
        await rig.pool.query(
            `INSERT INTO cortex_background_calls (call_id, short_id, thread_id, turn_id, tool_call_id, tool, class, state, executor_id, incarnation,
                 lease_expires_at, child_workflow_id)
             VALUES ($1, 'c-ghost', $2, 'turn-ghost', 'g1', 'research', 'child', 'running', 'host', 'child', 'infinity', $3)`,
            [`turn-ghost:${threadId}`, threadId, ghost.workflowID],
        );

        await turns.background.sweep();

        expect((await callRows(threadId)).map((row) => row.state)).toEqual(["interrupted"]);
        expect((await itemsOf(threadId, "call.interrupted")).map((item) => item.wake)).toEqual([false]);
    });
});

/** Wait for the wake turn that the end of a call starts. It reads the provider of the moment, thus no later test may meet it. */
async function wakeTurnEnded(threadId: string): Promise<void> {
    const wakes = async () => (await rig.pool.query<{ turn_id: string }>("SELECT turn_id FROM cortex_thread_wakes WHERE thread_id = $1", [threadId])).rows;
    await waitUntilAsync(async () => (await wakes()).length > 0);
    for (const wake of await wakes()) {
        // The claim records the wake before it starts the workflow.
        await waitUntilAsync(async () => (await DBOS.getWorkflowStatus(wake.turn_id)) !== null);
        await DBOS.retrieveWorkflow(wake.turn_id).getResult();
    }
}

/** A call.done item of a call that ended on a thread. */
function doneItemOf(threadId: string, callId: string) {
    return defaultKindRegistry().itemOf("call.done", {
        threadId,
        source: `call:${callId}`,
        payload: { callId, shortId: `c-${callId}`, tool: "slow_lookup", summary: `result ${callId}` },
    });
}

/** A thread that a person opened in the project `p1`, as the open of a turn records it. */
async function newThreadOf(threadId: string): Promise<void> {
    (await createThreadStore(rig.pool).createThread({ threadId, analysisId: ANALYSIS, title: "A thread", userId: "user-1" }))._unsafeUnwrap();
    (await recordThreadProject(rig.pool, threadId, "p1"))._unsafeUnwrap();
}

describe("the wake turns of a chat turn workflow", () => {
    it("starts no wake turn for a thread that no person opened in a project, and the items wait for the turn of a person", async () => {
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([reply([text("Both lookups ended.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        (await createThreadStore(rig.pool).createThread({ threadId, analysisId: ANALYSIS, title: "A thread", userId: "user-1" }))._unsafeUnwrap();
        (await putItem(rig.pool, doneItemOf(threadId, "early")))._unsafeUnwrap();

        await turns.background.wake(threadId);

        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        expect(rows).toEqual([{ active_turn_id: null }]);
        expect(scripted.calls).toHaveLength(0);
        await readAll(await startTurn(threadId, "what ended?"));
        expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("result early");
        expect((await createThreadStore(rig.pool).getThread(threadId))._unsafeUnwrap()?.projectId).toBe("p1");
    });

    it("starts one wake turn for a burst of items, opens it with the items and no user message, and names the origin", async () => {
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([reply([text("The lookups ended.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const ids = Array.from({ length: 20 }, (_, n) => `w${n}`);
        await Promise.all(
            ids.map(async (id) => {
                (await putItem(rig.pool, doneItemOf(threadId, id)))._unsafeUnwrap();
                await turns.background.wake(threadId);
            }),
        );
        const turnId = wakeTurnIdOf(`call.done:${ids[0] ?? ""}`);
        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        const started = rows[0]?.active_turn_id ?? turnId;
        expect(ids.map((id) => wakeTurnIdOf(`call.done:${id}`))).toContain(started);
        await DBOS.retrieveWorkflow(started).getResult();

        expect(scripted.calls).toHaveLength(1);
        const prompt = JSON.stringify(scripted.calls[0]?.prompt);
        for (const id of ids) expect(prompt).toContain(`result ${id}`);
        const { rows: turnRows } = await rig.pool.query<{ origin: string | null; status: string }>(
            "SELECT origin, status FROM cortex_thread_turns WHERE thread_id = $1",
            [threadId],
        );
        expect(turnRows).toEqual([{ origin: "notification", status: "done" }]);
        const stored = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap().flat();
        expect(stored[0]?.message).toMatchObject({ role: "user", providerOptions: { cortex: { synthetic: true, turnStart: "notification" } } });
        expect(stored.filter((row) => row.message.role === "user" && row.message.providerOptions?.cortex?.synthetic !== true)).toEqual([]);
        const frames = await readAll(started);
        expect(frames[0]).toMatchObject({ type: "message-start", role: "assistant", origin: "notification" });
        expect(frames.some((frame) => frame.type === "message-start" && frame.role === "user")).toBe(false);
        expect((await transcriptOf(threadId)).filter((message) => message.role === "system")).toHaveLength(20);
    });

    it("wakes a thread in the current analysis project after an analysis move", async () => {
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([reply([text("Awake in p2.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await setAnalysisProject(rig.pool, ANALYSIS, "p2"))._unsafeUnwrap();
        (await putItem(rig.pool, doneItemOf(threadId, "moved-wake")))._unsafeUnwrap();

        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf("call.done:moved-wake");
        await DBOS.retrieveWorkflow(turnId).getResult();

        const status = await DBOS.getWorkflowStatus(turnId);
        expect(status?.input).toMatchObject([{ projectId: "p2" }]);
    });

    it("releases the thread and holds the wake item when reading the analysis project fails", async () => {
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([reply([text("Later.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await putItem(rig.pool, doneItemOf(threadId, "project-read-fail")))._unsafeUnwrap();
        await rig.pool.query("ALTER TABLE cortex_analysis_projects RENAME TO cortex_analysis_projects_hidden");
        try {
            await turns.background.wake(threadId);
        } finally {
            await rig.pool.query("ALTER TABLE cortex_analysis_projects_hidden RENAME TO cortex_analysis_projects");
        }

        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        expect(rows).toEqual([{ active_turn_id: null }]);
        expect((await itemsOf(threadId, "call.done")).map((item) => item.state)).toEqual(["new"]);

        await turns.background.wake(threadId);
        await DBOS.retrieveWorkflow(wakeTurnIdOf("call.done:project-read-fail")).getResult();
        expect((await itemsOf(threadId, "call.done")).map((item) => item.state)).toEqual(["taken"]);
    });

    it("holds the items when the thread used its wake turns of the hour, and the next user turn takes them", async () => {
        credentialAfterRestart = makeLocalAuth();
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        await rig.pool.query("INSERT INTO cortex_thread_wakes (thread_id, turn_id) SELECT $1, 'notify-' || g FROM generate_series(1, 20) AS g", [threadId]);
        (await putItem(rig.pool, doneItemOf(threadId, "capped-1")))._unsafeUnwrap();
        await turns.background.wake(threadId);
        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        expect(rows[0]?.active_turn_id).toBeNull();

        const scripted = scriptedModel([reply([text("The lookup ended while you were away.")])]);
        provider = scripted.provider;
        await DBOS.retrieveWorkflow(await startTurn(threadId, "anything new?")).getResult();
        expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("result capped-1");
        expect((await itemsOf(threadId, "call.done")).map((item) => item.state)).toEqual(["taken"]);
    });

    it("starts no wake turn for a thread with no credential, the thread waits for a person, and a user turn takes the item", async () => {
        credentialAfterRestart = undefined;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await putItem(rig.pool, doneItemOf(threadId, "nocred-1")))._unsafeUnwrap();
        await turns.background.wake(threadId);

        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        expect(rows[0]?.active_turn_id).toBeNull();
        expect((await work.threadsWaitingForPerson(ANALYSIS)).map((thread) => thread.threadId)).toContain(threadId);

        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([reply([text("Here is what happened.")])]);
        provider = scripted.provider;
        await DBOS.retrieveWorkflow(await startTurn(threadId, "I am back")).getResult();
        expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("result nocred-1");
        expect((await work.threadsWaitingForPerson(ANALYSIS)).map((thread) => thread.threadId)).not.toContain(threadId);
    });

    it("gives a promoted sub-agent the credential of its thread after its turn ended, and wakes no thread that the host gives no credential for", async () => {
        credentialAfterRestart = undefined;
        let childWaiting = false;
        let releaseChild: () => void = () => undefined;
        childProvider = scriptedModel([
            async () => {
                childWaiting = true;
                await new Promise<void>((resolve) => (releaseChild = resolve));
                return callTools(toolCall("k1", "child_park", {}));
            },
            reply([text("the late report")]),
        ]).provider;
        provider = scriptedModel([callTools(toolCall("t1", "research", { brief: "late" })), reply([text("It runs in the background.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "start the research");
        await waitUntil(() => childWaiting);
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
        await DBOS.retrieveWorkflow(turnId).getResult();
        releaseChild();
        await DBOS.retrieveWorkflow(`${turnId}-t1`).getResult();

        // The end of the child put its item. The cache still holds the credential of the open, but only the host can let a wake start.
        await waitUntilAsync(async () => await waitsForPerson(threadId));
        expect(await DBOS.getWorkflowStatus(wakeTurnIdOf(`call.done:${turnId}:t1`))).toBeNull();
        credentialAfterRestart = makeLocalAuth();
    }, 30_000);

    it("gives two threads their own sub-agents, when the id of an item and of a call of one thread make the text of the other thread", async () => {
        credentialAfterRestart = makeLocalAuth();
        const item = rig.nextWorkflowId();
        const briefs: string[] = [];
        for (const [id, call] of [
            [item, "b-c"],
            [`${item}-b`, "c"],
        ] as const) {
            const child = scriptedModel([reply([text(`the result of ${call}`)])]);
            childProvider = child.provider;
            provider = scriptedModel([callTools(toolCall(call, "research", { brief: `the brief of ${call}` })), reply([text("Done.")])]).provider;
            const threadId = `thread-${rig.nextWorkflowId()}`;
            await newThreadOf(threadId);
            (await putItem(rig.pool, doneItemOf(threadId, id)))._unsafeUnwrap();
            await turns.background.wake(threadId);
            await DBOS.retrieveWorkflow(await turnOf(threadId)).getResult();
            briefs.push(JSON.stringify(child.calls[0]?.prompt ?? "no sub-agent ran"));
        }
        expect(briefs[0]).toContain("the brief of b-c");
        expect(briefs[1]).toContain("the brief of c");
    }, 30_000);

    it("holds the item of an ended wake turn for a person, and the next item starts its own turn", async () => {
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([reply([text("The second lookup ended.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const ended = await DBOS.startWorkflow(parkedGrandchild, { workflowID: wakeTurnIdOf(`call.done:${threadId}-x`) })();
        await DBOS.cancelWorkflow(ended.workflowID);
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-x`)))._unsafeUnwrap();
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-y`)))._unsafeUnwrap();

        await turns.background.wake(threadId);

        const next = wakeTurnIdOf(`call.done:${threadId}-y`);
        expect(await DBOS.retrieveWorkflow(next).getResult()).toMatchObject({ status: "done" });
        const { rows } = await rig.pool.query<{ item_id: string; taken_by_turn: string | null; wake: boolean }>(
            "SELECT item_id, taken_by_turn, wake FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY seq",
            [threadId],
        );
        // The held item wakes nothing, and the turn of the next item takes it with its own.
        expect(rows).toEqual([
            { item_id: `call.done:${threadId}-x`, taken_by_turn: next, wake: false },
            { item_id: `call.done:${threadId}-y`, taken_by_turn: next, wake: true },
        ]);
        expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain(`result ${threadId}-x`);
    });

    it("starts one turn for the item of a wake turn of an earlier release that ended before it took the item", async () => {
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([reply([text("The lookup ended.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const ended = await DBOS.startWorkflow(parkedGrandchild, { workflowID: `notify-call.done:${threadId}-old` })();
        await DBOS.cancelWorkflow(ended.workflowID);
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-old`)))._unsafeUnwrap();

        await Promise.all([turns.background.wake(threadId), turns.background.wake(threadId)]);
        const turnId = await turnOf(threadId);
        await DBOS.retrieveWorkflow(turnId).getResult();
        await turns.background.wake(threadId);

        expect(turnId).toBe(wakeTurnIdOf(`call.done:${threadId}-old`));
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        expect(scripted.calls).toHaveLength(1);
        expect((await itemsOf(threadId, "call.done")).map((item) => item.state)).toEqual(["taken"]);
    }, 30_000);

    it("holds the only item of an ended wake turn, and the thread waits for a person", async () => {
        credentialAfterRestart = makeLocalAuth();
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const ended = await DBOS.startWorkflow(parkedGrandchild, { workflowID: wakeTurnIdOf(`call.done:${threadId}-only`) })();
        await DBOS.cancelWorkflow(ended.workflowID);
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-only`)))._unsafeUnwrap();

        await turns.background.wake(threadId);

        expect((await itemsOf(threadId, "call.done")).map((item) => [item.state, item.wake])).toEqual([["new", false]]);
        expect((await work.threadsWaitingForPerson(ANALYSIS)).map((thread) => thread.threadId)).toContain(threadId);
    });

    it("treats a credential read that throws as no credential, and the thread waits for a person", async () => {
        credentialThrows = true;
        try {
            const threadId = `thread-${rig.nextWorkflowId()}`;
            await newThreadOf(threadId);
            (await putItem(rig.pool, doneItemOf(threadId, "throws-1")))._unsafeUnwrap();
            await turns.background.wake(threadId);

            expect((await work.threadsWaitingForPerson(ANALYSIS)).map((thread) => thread.threadId)).toContain(threadId);
            expect((await itemsOf(threadId, "call.done")).map((item) => item.state)).toEqual(["new"]);
        } finally {
            credentialThrows = false;
        }
    });

    it("keeps the items that a canceled wake turn stored, and the stop frees the thread", async () => {
        credentialAfterRestart = makeLocalAuth();
        let requested = false;
        let releaseModel: () => void = () => undefined;
        provider = scriptedModel([
            async () => {
                requested = true;
                await new Promise<void>((resolve) => (releaseModel = resolve));
                return reply([text("too late")]);
            },
        ]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-early`)))._unsafeUnwrap();
        await turns.background.wake(threadId);
        const wake = wakeTurnIdOf(`call.done:${threadId}-early`);
        await waitUntil(() => requested);
        // The host of the turn goes away after the take: its body leaves this process before it stores a row.
        await DBOS.cancelWorkflow(wake);
        releaseModel();
        await executionLeft(wake, 15_000);
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1", [wake]);

        await turns.stop(wake);

        // The opening of the turn stored the item before the first request, thus the item stays with the turn.
        expect((await itemsOf(threadId, "call.done")).map((item) => [item.state, item.wake])).toEqual([["taken", true]]);
        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        expect(rows[0]?.active_turn_id).toBeNull();
    }, 30_000);

    it("opens the next turn for a message that waited at a stop as a turn of the user", async () => {
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([callTools(toolCall("g1", "gate", {})), reply([text("Here is the answer to the second message.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "start the long call");
        await waitUntil(() => gateRunning);
        const queued = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "the second message" });
        if (queued.kind !== "queued") throw new Error(`the message did not join the turn: ${queued.kind}`);
        await turns.stop(turnId);
        openGate();
        await DBOS.retrieveWorkflow(turnId).getResult();

        const next = wakeTurnIdOf(queued.itemId);
        await waitUntilAsync(async () => (await DBOS.getWorkflowStatus(next)) !== null);
        expect(await DBOS.retrieveWorkflow(next).getResult()).toMatchObject({ status: "done" });
        const frames = await readAll(next);
        expect(frames.slice(0, 2)).toMatchObject([
            { type: "message-start", role: "user", messageId: queued.itemId, text: "the second message", origin: "user" },
            { type: "message-start", role: "assistant" },
        ]);
        expect(Reflect.get(frames[1] ?? {}, "origin")).toBeUndefined();
        const { rows } = await rig.pool.query<{ origin: string | null }>("SELECT origin FROM cortex_thread_turns WHERE thread_id = $1 ORDER BY start_seq", [
            threadId,
        ]);
        expect(rows.map((row) => row.origin)).toEqual(["user", "user"]);
    });

    it("wakes the thread at the stop of a turn of a different process, and the message that waited opens the next turn", async () => {
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([callTools(toolCall("g2", "gate", {})), reply([text("The answer after the stop.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "start the long call");
        await waitUntil(() => gateRunning);
        const queued = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "a message that waits" });
        if (queued.kind !== "queued") throw new Error(`the message did not join the turn: ${queued.kind}`);
        // The host of the turn goes away: its body leaves this process, and the workflow stays PENDING with no host here.
        await DBOS.cancelWorkflow(turnId);
        openGate();
        await executionLeft(turnId, 15_000);
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1", [turnId]);

        await turns.stop(turnId);

        const next = wakeTurnIdOf(queued.itemId);
        await waitUntilAsync(async () => (await DBOS.getWorkflowStatus(next)) !== null);
        expect(await DBOS.retrieveWorkflow(next).getResult()).toMatchObject({ status: "done" });
        expect(JSON.stringify(scripted.calls.at(-1)?.prompt)).toContain("a message that waits");
    }, 30_000);
});

describe("the scenarios of the inbox and the background calls", () => {
    it("takes a message that a different process puts at the next boundary of the turn, within one second", async () => {
        let hung = false;
        let restartedAt = 0;
        const scripted = scriptedModel([
            hanging(() => (hung = true)),
            () => {
                restartedAt = Date.now();
                return reply([text("Here is the answer to both.")]);
            },
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "the first question");
        await waitUntil(() => hung);

        // The second process has its own pool, as a different host has.
        const sender = new Pool(rig.pool.options);
        try {
            const item = defaultKindRegistry().itemOf("user.message", {
                threadId,
                source: "user",
                payload: { messageId: `${threadId}-m2`, text: "and a second question" },
            });
            (await putItem(sender, item))._unsafeUnwrap();
            const sentAt = Date.now();
            (await sendSignal(sender, { target: `turn:${turnId}`, kind: "message", payload: { itemId: item.id } }))._unsafeUnwrap();
            expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });
            expect(restartedAt - sentAt).toBeLessThan(1_000);
        } finally {
            await sender.end();
        }
        expect(JSON.stringify(scripted.calls.at(-1)?.prompt)).toContain("and a second question");
        expect((await itemsOf(threadId, "user.message")).every((row) => row.state === "taken")).toBe(true);
    });

    it("starts no turn for an item without the wake flag, and the next user turn takes it", async () => {
        credentialAfterRestart = makeLocalAuth();
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await putItem(rig.pool, { ...doneItemOf(threadId, `${threadId}-quiet`), wake: false }))._unsafeUnwrap();
        await turns.background.wake(threadId);

        const { rows } = await rig.pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        expect(rows[0]?.active_turn_id).toBeNull();
        expect((await itemsOf(threadId, "call.done")).map((item) => item.state)).toEqual(["new"]);

        const scripted = scriptedModel([reply([text("A quiet lookup ended.")])]);
        provider = scripted.provider;
        await DBOS.retrieveWorkflow(await startTurn(threadId, "anything new?")).getResult();
        expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain(`result ${threadId}-quiet`);
        expect((await itemsOf(threadId, "call.done")).map((item) => item.state)).toEqual(["taken"]);
    });

    /** Start a turn with one promotable call, promote it with a message, and give the item of its end. */
    async function promotedEnd(tool: string, callId: string) {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        provider = scriptedModel([callTools(toolCall(callId, tool, {})), reply([text("It runs in the background.")]), reply([text("It ended.")])]).provider;
        const turnId = await startTurn(threadId, "start the lookup");
        await waitUntil(() => lookupStarted.has(callId));
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
        await DBOS.retrieveWorkflow(turnId).getResult();
        lookupGates.get(callId)?.();
        await waitUntilAsync(async () => (await itemsOf(threadId, "call.done")).length === 1);
        const { rows } = await rig.pool.query<{ payload: { summary?: unknown }; payload_ref: string | null }>(
            "SELECT payload, payload_ref FROM cortex_inbox_items WHERE thread_id = $1 AND kind = 'call.done'",
            [threadId],
        );
        await wakeTurnEnded(threadId);
        return { threadId, turnId, item: rows[0] };
    }

    it("keeps a large output of a promoted call out of the context, as the cut model view with its reference", async () => {
        const { item } = await promotedEnd("big_lookup", "big-1");

        const summary = typeof item?.payload.summary === "string" ? item.payload.summary : "";
        expect(summary.length).toBeLessThan(TOOL_RESULT_CAP);
        expect(summary).toContain("[Tool result cut:");
        expect(item?.payload_ref?.startsWith("to_")).toBe(true);
        expect(summary).toContain(item?.payload_ref ?? "absent");
    });

    it("gives the item of a promoted call the summary that its tool declares", async () => {
        const { item } = await promotedEnd("counted_lookup", "counted-1");

        expect(item?.payload.summary).toBe("3 files");
        expect(item?.payload_ref).toBe("files-ref");
    });

    it("runs an inline call to its end and moves the other call of the reply to the background", async () => {
        const scripted = scriptedModel([
            callTools(toolCall("g3", "gate", {}), toolCall("l3", "slow_lookup", { gene: "EGFR" })),
            reply([text("The gate opened, and the lookup runs.")]),
            reply([text("The lookup ended.")]),
        ]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "open the gate and look up EGFR");
        await waitUntil(() => gateRunning || lookupStarted.has("l3"));
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and the second question" });
        await waitUntil(() => gateRunning);
        openGate();
        const frames = await readAll(turnId);
        await DBOS.retrieveWorkflow(turnId).getResult();

        const outcomes = Object.fromEntries(frames.flatMap((frame) => (frame.type === "tool-finished" ? [[frame.toolUseId, frame.outcome]] : [])));
        expect(outcomes).toEqual({ g3: "ok", l3: "backgrounded" });
        const prompt = promptTexts(scripted.calls[1]);
        expect(prompt.at(-1)).toContain("and the second question");
        lookupGates.get("l3")?.();
        await wakeTurnEnded(threadId);
    });

    it("keeps the placeholder of a promoted call at the exit of the turn, and adds no not-run result", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        provider = scriptedModel([callTools(toolCall("l4", "slow_lookup", { gene: "MYC" })), reply([text("It runs.")]), reply([text("It ended.")])]).provider;
        const turnId = await startTurn(threadId, "look up MYC");
        await waitUntil(() => lookupStarted.has("l4"));
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
        await DBOS.retrieveWorkflow(turnId).getResult();

        const stored = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap().flat();
        const results = stored.flatMap((row) =>
            row.message.role === "tool" ? row.message.content.flatMap((part) => (part.type === "tool-result" && part.toolCallId === "l4" ? [part] : [])) : [],
        );
        expect(results).toHaveLength(1);
        expect(JSON.stringify(results[0]?.output)).toContain("continues in the background");
        lookupGates.get("l4")?.();
        await wakeTurnEnded(threadId);
    });

    it("lists a promoted sub-agent that pauses on a credential under its call", async () => {
        credentialAfterRestart = makeLocalAuth();
        let childWaiting = false;
        let releaseChild: () => void = () => undefined;
        childProvider = scriptedModel([
            async () => {
                childWaiting = true;
                await new Promise<void>((resolve) => (releaseChild = resolve));
                return callTools(toolCall("k2", "child_park", {}));
            },
            reply([text("a late report")]),
        ]).provider;
        provider = scriptedModel([
            callTools(toolCall("pp1", "pausing_research", { brief: "plan it" })),
            reply([text("It runs.")]),
            reply([text("It ended.")]),
        ]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "plan the analysis");
        await waitUntil(() => childWaiting);
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
        await DBOS.retrieveWorkflow(turnId).getResult();
        const childId = `${turnId}-pp1`;

        // The thread loses its credential, thus the next model request of the child pauses.
        credentialAfterRestart = undefined;
        turnCredentials.drop(threadId);
        releaseChild();
        const listed = async () => (await work.list(ANALYSIS)).find((item) => item.workId === `${turnId}:pp1`);
        await waitUntilAsync(async () => ((await listed())?.waiting.length ?? 0) > 0);

        expect(await listed()).toMatchObject({ kind: "call", waiting: [{ workflowId: childId, state: "paused", cause: { kind: "credential" } }] });
        expect((await work.list(ANALYSIS)).some((item) => item.workId === turnId)).toBe(false);
        expect(await turns.stopCall(`${turnId}:pp1`)).toEqual({ kind: "stopped" });
        credentialAfterRestart = makeLocalAuth();
    }, 30_000);
});

/** The run of an ad hoc call. It ends at once. */
const adHocRun = DBOS.registerWorkflow(
    (_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> => {
        const runId = DBOS.workflowID ?? "";
        return Promise.resolve({ runId, workflowId: runId, status: "completed", completedSteps: [], failedSteps: [], canceledSteps: [] });
    },
    { name: "chat-turn-ad-hoc-run" },
);

describe("the calls of one id in a chat turn workflow", () => {
    it("starts a run for each ad hoc call, when the provider gives the calls of two turns one id", async () => {
        credentialAfterRestart = makeLocalAuth();
        (await upsertAnalysis(rig.pool, ANALYSIS))._unsafeUnwrap();
        const services = testCatalogServices(createInMemoryCatalog());
        const catalog = await resolveCatalog(services.catalogs.for({ kind: "analysis", analysisId: ANALYSIS }, testCatalogSession()));
        extraTools = [
            createExecuteAnalysisTool(
                {
                    pool: rig.pool,
                    services,
                    runModels: TEST_RUN_MODELS,
                    executeAnalysisWorkflow: adHocRun,
                    runAuthorizer: createLocalRunAuthorizer(),
                    runLauncher: createDbosRunLauncher({ pool: rig.pool }),
                    endDeadRun: noDeadRun,
                },
                plannerCatalogOf(catalog),
            ),
        ];
        const threadId = `thread-${rig.nextWorkflowId()}`;
        try {
            for (const title of ["Plot A", "Plot B"]) {
                const call = toolCall("call_0", "execute_analysis", { mode: "adhoc", title, request: `Do ${title}.` });
                provider = scriptedModel([callTools(call), reply([text("It runs.")])]).provider;
                await DBOS.retrieveWorkflow(await startTurn(threadId)).getResult();
            }

            const { rows } = await rig.pool.query<{ plan: string }>(
                "SELECT plan::text FROM cortex_runs JOIN cortex_plans USING (plan_id) WHERE cortex_runs.thread_id = $1 ORDER BY cortex_runs.started_at",
                [threadId],
            );
            expect(rows.map(({ plan }) => ["Plot A", "Plot B"].filter((title) => plan.includes(title)))).toEqual([["Plot A"], ["Plot B"]]);
        } finally {
            extraTools = [];
            // The row of a run stays active with no real run workflow, thus the later cases of this file must not meet it.
            await rig.pool.query("DELETE FROM cortex_runs WHERE thread_id = $1", [threadId]);
        }
    });

    it("runs a call one time after its approval, when the ask is from before the change of the ids", async () => {
        credentialAfterRestart = makeLocalAuth();
        guardedRuns = 0;
        provider = scriptedModel([
            callTools(toolCall("call_0", "echo", { text: "a" })),
            callTools(toolCall("call_0", "guarded", {})),
            reply([text("It ran.")]),
        ]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const realPatch = DBOS.patch.bind(DBOS);
        // A patch that gives false with no record makes the body run the operations of a turn from before the upgrade.
        const patch = spyOn(DBOS, "patch").mockImplementation((name) => (name === DISTINCT_CALL_IDS_PATCH ? Promise.resolve(false) : realPatch(name)));
        let steps: string[];
        try {
            const turnId = await startTurn(threadId);
            await waitUntilAsync(async () => (await askOf(threadId))?.status === "pending");
            const ask = await askOf(threadId);
            const ended = executionLeft(turnId).then(() => patch.mockRestore());
            const recovered = await recoverAtCrashPoint<ChatTurnEnd>(turnId, () => true, { ended });
            await turns.answer(ask?.id ?? "", { kind: "once" });
            await recovered.getResult();
            steps = ((await DBOS.listWorkflowSteps(turnId)) ?? []).map((step) => step.name).filter((name) => name.includes("call_"));
        } finally {
            patch.mockRestore();
        }

        expect(guardedRuns).toBe(1);
        expect(steps).toEqual(["echo.call_0", "guarded.call_0"]);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
    }, 30_000);
});

describe("the approval of a chat turn workflow", () => {
    it("denies the call when the user rejects it, and stops the turn", async () => {
        guardedRuns = 0;
        const scripted = scriptedModel([callTools(toolCall("g1", "guarded", {}))]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await waitUntilAsync(async () => (await askOf(threadId))?.status === "pending");
        const ask = await askOf(threadId);
        if (ask === undefined) throw new Error("the turn raised no ask");
        await turns.answer(ask.id, { kind: "reject", feedback: "not now" });
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(guardedRuns).toBe(0);
        expect(scripted.calls).toHaveLength(1);
        expect(await askOf(threadId)).toMatchObject({ status: "rejected" });
        const frames = await readAll(turnId);
        expect(frames.find((frame) => frame.type === "tool-finished")).toMatchObject({ outcome: "denied" });
    });

    it("runs the call with no wait when the user holds a grant for its command", async () => {
        guardedRuns = 0;
        const gateway = createAskGateway({ pool: rig.pool });
        const earlier = `ask-${rig.nextWorkflowId()}`;
        await gateway.raise(earlier, { title: "Run the script", command: "Rscript go.R" }, { analysisId: ANALYSIS, orgId: "org-1", userId: "user-1" });
        expect(await gateway.answer(earlier, { kind: "always" })).toBe("applied");
        provider = scriptedModel([callTools(toolCall("g1", "guarded", {})), reply([text("It ran.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        try {
            const turnId = await startTurn(threadId);
            await DBOS.retrieveWorkflow(turnId).getResult();

            expect(guardedRuns).toBe(1);
            expect(await askOf(threadId)).toMatchObject({ status: "resolved" });
            const frames = await readAll(turnId);
            expect(frames.find((frame) => frame.type === "data-ask")).toMatchObject({ status: "resolved", reply: "always" });
        } finally {
            // The grant lasts for the analysis, thus the later cases of this file must not meet it.
            await rig.pool.query("DELETE FROM cortex_ask_grants WHERE analysis_id = $1", [ANALYSIS]);
        }
    });

    it("raises the ask in the organization of the credential that the thread has at that moment", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        provider = scriptedModel([callTools(toolCall("g1", "guarded", {}))], {
            resolveRequestHeaders: () => {
                turnCredentials.put(threadId, { auth: makeLocalAuth(), identity: { user: "user-1", org: "org-7" } });
                return okAsync({});
            },
        }).provider;

        const turnId = await startTurn(threadId);
        await waitUntilAsync(async () => (await askOf(threadId))?.status === "pending");
        const ask = await askOf(threadId);
        if (ask === undefined) throw new Error("the turn raised no ask");
        const { rows } = await rig.pool.query<{ org_id: string }>("SELECT org_id FROM cortex_asks WHERE id = $1", [ask.id]);
        await turns.answer(ask.id, { kind: "reject" });
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(rows).toEqual([{ org_id: "org-7" }]);
    });

    it("expires an ask that nobody answers, and denies the call", async () => {
        guardedRuns = 0;
        askWaitSeconds = 1;
        provider = scriptedModel([callTools(toolCall("g1", "guarded", {}))]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await DBOS.retrieveWorkflow(turnId).getResult();
        askWaitSeconds = 60;

        expect(guardedRuns).toBe(0);
        expect(await askOf(threadId)).toMatchObject({ status: "expired" });
    });
});

describe("the sub-agents of a chat turn workflow", () => {
    it("pauses a sub-agent under its turn, and a resume of the turn ends the wait of the child", async () => {
        credentialAfterRestart = makeLocalAuth();
        const child = scriptedModel([{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }, reply([text("a late report")])]);
        childProvider = child.provider;
        provider = scriptedModel([callTools(toolCall("p1", "pausing_research", { brief: "a" })), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const childId = `${turnId}-p1`;
        expect(await pausedWorkOf(turnId)).toMatchObject({
            kind: "turn",
            threadId,
            waiting: [{ workflowId: childId, state: "paused", cause: { kind: "host", reason: "payment_required" } }],
        });
        const rows = (await queryPausesOfWork(rig.pool, { analysisId: ANALYSIS }, turnId))._unsafeUnwrap();
        expect(rows.map((row) => ({ workflowId: row.workflowId, waiter: row.waiter, userId: row.userId }))).toEqual([
            { workflowId: childId, waiter: { kind: "sub-agent", agentId: PAUSING_RESEARCHER }, userId: "user-1" },
        ]);
        expect(await work.resume(secondPerson(), turnId)).toEqual({
            kind: "refused",
            cause: "other_person",
            userId: "user-1",
            reason: "only the person who started the work resumes it",
        });
        expect(turnCredentials.of({ threadId, turnId })).toMatchObject({ token: SECRET });
        expect(turnCredentials.identityOf(threadId)).toEqual({ user: "user-1", org: "org-1" });
        expect(await messagesTo(childId)).toBe(0);
        expect(await pausedWorkOf(turnId)).toMatchObject({ waiting: [{ workflowId: childId, state: "paused" }] });
        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });

        const frames = await readAll(turnId);
        expect(textOf(frames)).toBe("Done.");
        expect(child.calls).toHaveLength(2);
        const pauses = frames.filter((frame) => frame.type === "data-pause");
        expect(pauses.map((frame) => ("data" in frame ? frame.data : frame))).toEqual([
            expect.objectContaining({ state: "paused", waiter: { kind: "sub-agent", agentId: PAUSING_RESEARCHER } }),
            expect.objectContaining({ state: "running", waiter: { kind: "sub-agent", agentId: PAUSING_RESEARCHER }, end: "resume" }),
        ]);
        expect(pauses.map((frame) => frame.source?.callPath.join("/"))).toEqual([
            `conversation-agent/${PAUSING_RESEARCHER}`,
            `conversation-agent/${PAUSING_RESEARCHER}`,
        ]);
        // The stream closes before the last steps of the turn, and the turn is active work until its workflow ends.
        await DBOS.retrieveWorkflow(turnId).getResult();
        expect(await work.list(ANALYSIS)).toEqual([]);
    });

    it("pauses a recovered child with no credential, and a resume of the turn continues the child under that credential", async () => {
        credentialAfterRestart = makeLocalAuth();
        childParked = false;
        parkChildTool = true;
        const child = scriptedModel([callTools(toolCall("k1", "child_park", {})), reply([text("a report")])], { resolveRequestHeaders: tokenHeaders });
        childProvider = child.provider;
        provider = scriptedModel([callTools(toolCall("p1", "pausing_research", { brief: "a" })), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const childId = `${turnId}-p1`;
        await waitUntil(() => childParked);
        // The cancel of the turn and its child is the crash. The recovery runs where the turn has no live credential.
        await DBOS.cancelWorkflow(turnId, { cancelChildren: true });
        await executionLeft(childId, 15_000);
        credentialAfterRestart = undefined;
        turnCredentials.drop(threadId);
        await executionLeft(turnId, 15_000);
        await DBOS.resumeWorkflow(childId);
        const handle = await DBOS.resumeWorkflow(turnId);

        expect(await pausedWorkOf(turnId)).toMatchObject({ waiting: [{ workflowId: childId, state: "paused", cause: { kind: "credential" } }] });
        expect(await work.resume(sessionWithSecret(), turnId)).toEqual({ kind: "resumed", workflows: 1 });
        await handle.getResult();

        expect(child.calls).toHaveLength(2);
        expect(child.calls[1]?.headers?.[TOKEN_HEADER]).toBe(SECRET);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        credentialAfterRestart = makeLocalAuth();
    }, 30_000);

    it("runs the sub-agents of one reply as child workflows at the same time, and adds their usage to the turn", async () => {
        credentialAfterRestart = makeLocalAuth();
        let started = 0;
        // Each child answers only after both children called the model, thus two children that run one after the
        // other never answer.
        const together: ScriptStep = async () => {
            started += 1;
            await waitUntil(() => started >= 2);
            return reply([text("a report")], "stop", { inputTokens: 100, outputTokens: 20 });
        };
        childProvider = scriptedModel([together, together]).provider;
        provider = scriptedModel([
            callTools(toolCall("r1", "research", { brief: "a" }), toolCall("r2", "research", { brief: "b" })),
            reply([text("Both done.")], "stop", { inputTokens: 10, outputTokens: 5 }),
        ]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const frames = await readAll(turnId);

        expect(textOf(frames)).toBe("Both done.");
        expect((await DBOS.getWorkflowStatus(`${turnId}-r1`))?.status).toBe("SUCCESS");
        expect((await DBOS.getWorkflowStatus(`${turnId}-r2`))?.status).toBe("SUCCESS");
        expect(frames.filter((frame) => frame.type === "tool-finished")).toMatchObject([{ outcome: "ok" }, { outcome: "ok" }]);
        expect(frames.at(-1)).toMatchObject({ type: "finish", finishReason: "stop", turnUsage: { inputTokens: 210, outputTokens: 45 } });
        // The read merges the stream of each child, and each frame of a child carries the call path of the sub-agent.
        const childFrames = frames.filter((frame) => frame.source?.callPath.at(-1) === RESEARCHER);
        expect(childFrames.filter((frame) => frame.type === "iteration")).toHaveLength(2);
        expect(childFrames.every((frame) => frame.source?.callPath.join("/") === `conversation-agent/${RESEARCHER}`)).toBe(true);
    }, 30_000);

    it("runs a sub-agent for each call, when the provider gives the calls of two replies one id", async () => {
        credentialAfterRestart = makeLocalAuth();
        childProvider = scriptedModel([reply([text("report A")]), reply([text("report B")])]).provider;
        const root = scriptedModel([
            callTools(toolCall("call_0", "research", { brief: "a" })),
            callTools(toolCall("call_0", "research", { brief: "b" })),
            reply([text("Done.")]),
        ]);
        provider = root.provider;

        const frames = await readAll(await startTurn(`thread-${rig.nextWorkflowId()}`));

        expect(textOf(frames)).toBe("Done.");
        const results = (root.calls[2]?.prompt ?? [])
            .flatMap((message) => (message.role === "tool" ? message.content : []))
            .flatMap((part) => (part.type === "tool-result" ? [part.output] : []));
        expect(results).toEqual([
            { type: "json", value: { report: "report A" } },
            { type: "json", value: { report: "report B" } },
        ]);
    });

    it("gives the new operations of a changed body to a child that starts after the change", async () => {
        credentialAfterRestart = makeLocalAuth();
        researcherPatched.length = 0;
        childProvider = scriptedModel([reply([text("a report")])]).provider;
        provider = scriptedModel([callTools(toolCall("r1", "research", { brief: "a" })), reply([text("Done.")])]).provider;

        const turnId = await startTurn(`thread-${rig.nextWorkflowId()}`);
        const frames = await readAll(turnId);

        expect(textOf(frames)).toBe("Done.");
        expect(researcherPatched).toEqual([true]);
    });

    it("gives a body call the cap of its tool, thus a result that only the cap of the loop cuts arrives whole", async () => {
        credentialAfterRestart = makeLocalAuth();
        const report = "A finding. ".repeat(TOOL_RESULT_CAP / 8);
        childProvider = scriptedModel([reply([text(report)])]).provider;
        const root = scriptedModel([callTools(toolCall("r1", "research", { brief: "a" })), reply([text("Done.")])]);
        provider = root.provider;

        const turnId = await startTurn(`thread-${rig.nextWorkflowId()}`);
        const frames = await readAll(turnId);

        expect(textOf(frames)).toBe("Done.");
        expect(report.length).toBeGreaterThan(TOOL_RESULT_CAP);
        const results = (root.calls[1]?.prompt ?? [])
            .flatMap((message) => (message.role === "tool" ? message.content : []))
            .flatMap((part) => (part.type === "tool-result" ? [part.output] : []));
        expect(results).toEqual([{ type: "json", value: { report } }]);
    });

    it("recovers a child from its checkpoints, and the child makes no model request again", async () => {
        credentialAfterRestart = makeLocalAuth();
        childToolRuns = 0;
        childParked = false;
        parkChildTool = true;
        const child = scriptedModel([callTools(toolCall("k1", "child_park", {})), reply([text("a report")])]);
        childProvider = child.provider;
        const root = scriptedModel([callTools(toolCall("r1", "research", { brief: "a" })), reply([text("Done.")])]);
        provider = root.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        const childId = `${turnId}-r1`;
        await waitUntil(() => childParked);
        // The cancel of the turn cancels its child too, as a crash ends both. A cancelled execution runs until it reads
        // the cancel, thus the resume waits until the two left the engine.
        await DBOS.cancelWorkflow(turnId, { cancelChildren: true });
        await executionLeft(childId, 15_000);
        await executionLeft(turnId, 15_000);
        await DBOS.resumeWorkflow(childId);
        const handle = await DBOS.resumeWorkflow(turnId);
        await handle.getResult();

        expect(child.calls).toHaveLength(2);
        expect(root.calls).toHaveLength(2);
        expect(childToolRuns).toBe(2);
        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        const frames = await readAll(turnId);
        expect(textOf(frames)).toBe("Done.");
        // The call of the caller shows the activity of its child.
        expect(frames.filter((frame) => frame.type === "data-subagent-activity")).toMatchObject([{ toolCallId: "r1" }]);
    }, 30_000);
});

const work = createWork({
    get pool() {
        return rig.pool;
    },
    ...WORK_DEPS,
    stopCall: (callId) => turns.stopCall(callId),
});

/** A retryable failure of the model service. */
function unavailable(): APICallError {
    return new APICallError({
        message: "HTTP 503",
        url: "https://models.example/v1/messages",
        requestBodyValues: {},
        statusCode: 503,
        responseHeaders: { "retry-after-ms": "10" },
    });
}

/** A latch: `opened` settles when `open` runs. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { opened, open };
}

/** One request of {@link plannedModel}: the text it streams, and how its stream ends. */
type RequestPlan = {
    /** Settles before the request opens its stream, thus the model holds the request before its first output part. */
    readonly before?: () => Promise<void>;
    /** The text deltas of the reply. A function is a wait between two deltas. */
    readonly deltas: readonly (string | (() => Promise<void>))[];
    /** `hang`: the stream stays open until the cancel of its step ends it, as a crash in the middle of a reply does. */
    readonly end: "finish" | "hang";
};

/** A provider over a model that streams the planned text of each request, for a test that stops a reply while it streams. */
function plannedModel(plans: readonly RequestPlan[]): { readonly provider: ChatProvider; readonly calls: LanguageModelV4CallOptions[] } {
    const calls: LanguageModelV4CallOptions[] = [];
    const model = new MockLanguageModelV4({
        provider: "scripted",
        modelId: "scripted-model",
        doStream: async (call) => {
            const index = calls.length;
            calls.push(call);
            const plan = plans[index];
            if (plan === undefined) throw new Error(`the plan has no request ${index}`);
            await plan.before?.();
            const stream = new ReadableStream<LanguageModelV4StreamPart>({
                start(controller) {
                    void (async () => {
                        controller.enqueue({ type: "stream-start", warnings: [] });
                        controller.enqueue({ type: "response-metadata", id: `response-${index}`, modelId: "scripted-model", timestamp: new Date(0) });
                        controller.enqueue({ type: "text-start", id: "t" });
                        for (const delta of plan.deltas) {
                            if (typeof delta === "string") controller.enqueue({ type: "text-delta", id: "t", delta });
                            else await delta();
                        }
                        if (plan.end === "hang") return;
                        controller.enqueue({ type: "text-end", id: "t" });
                        controller.enqueue({
                            type: "finish",
                            finishReason: { unified: "stop", raw: "stop" },
                            usage: {
                                inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
                                outputTokens: { total: undefined, text: undefined, reasoning: undefined },
                            },
                        });
                        controller.close();
                    })().catch(() => undefined);
                },
            });
            return { stream };
        },
    });
    return { provider: createAiSdkProvider({ model, maxRetries: 0 }), calls };
}

/** The frames of a read, up to and including the first frame that `stop` accepts. The read ends at that frame. */
async function readUntil(turnId: string, stop: (frame: ChatFrame) => boolean, timeoutMs = 10_000): Promise<ChatFrame[]> {
    const frames: ChatFrame[] = [];
    const read = (async () => {
        for await (const frame of turns.read(turnId)) {
            frames.push(frame);
            if (stop(frame)) return frames;
        }
        throw new Error("the read ended before the frame that the test waits for");
    })();
    read.catch(() => undefined);
    return await Promise.race([read, Bun.sleep(timeoutMs).then(() => Promise.reject(new Error("the read did not give the frame in time")))]);
}

/** The assistant message that the frames of a turn fold to. */
function foldedAssistantOf(frames: readonly ChatFrame[]): ChatMessage | undefined {
    const start = frames.find((frame) => frame.type === "message-start" && frame.role === "assistant");
    if (start?.type !== "message-start") throw new Error("the frames have no assistant message-start");
    return frames
        .reduce<ChatMessage[]>((messages, frame) => applyChatFrame(messages, frame, start.messageId).messages, [])
        .find((message) => message.role === "assistant");
}

/** The text of the text parts of a message, joined. */
function textPartsOf(message: ChatMessage | undefined): string {
    return (message?.parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The parts of a message in order: the text of a text part, and the type of any other part. */
function partOrderOf(message: ChatMessage | undefined): string[] {
    return (message?.parts ?? []).map((part) => (part.type === "text" ? part.text : part.type));
}

/** The transcript of a thread as a host reads it after a reload. */
async function transcriptOf(threadId: string): Promise<ChatMessage[]> {
    const stored = (await createThreadHistory(rig.pool).loadAll(threadId))._unsafeUnwrap();
    return storedMessagesToChat(stored.flat());
}

/** The paused work of a turn, when the turn waits in a pause. */
async function pausedWorkOf(turnId: string, timeoutMs = 15_000): Promise<Work> {
    let found: Work | undefined;
    await waitUntilAsync(async () => {
        found = (await work.list(ANALYSIS)).find((candidate) => candidate.workId === turnId && candidate.waiting.length > 0);
        return found !== undefined;
    }, timeoutMs);
    if (found === undefined) throw new Error(`the turn ${turnId} did not pause`);
    return found;
}

async function waitUntilAsync(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error("the condition did not hold in time");
        await Bun.sleep(20);
    }
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) throw new Error("the condition did not hold in time");
        await Bun.sleep(10);
    }
}

/** A reader of a thread that keeps each event with the time of its arrival, until the test stops it. */
function threadReader(
    threadId: string,
    after?: ThreadCursor,
    read: (options: ReadThreadOptions) => AsyncGenerator<ThreadEvent> = (options) => turns.readThread(threadId, options),
) {
    const controller = new AbortController();
    const events: { readonly event: ThreadEvent; readonly at: number }[] = [];
    const done = (async () => {
        for await (const event of read({ after, signal: controller.signal })) events.push({ event, at: Date.now() });
    })();
    return {
        events: () => events.map((entry) => entry.event),
        arrivalOf: (match: (event: ThreadEvent) => boolean) => events.find((entry) => match(entry.event))?.at,
        async stop() {
            controller.abort();
            await done;
        },
    };
}

const endedOf = (turnId: string) => (event: ThreadEvent) => event.type === "turn-ended" && event.turnId === turnId;
const indexOf = (events: readonly ThreadEvent[], match: (event: ThreadEvent) => boolean): number => events.findIndex(match);

describe("the stream of a thread", () => {
    it("gives a wake turn live: the item, the start with the origin notification, the frames, and the end", async () => {
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([reply([text("The lookup ended.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            const callId = `${threadId}-w`;
            (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
            await turns.background.wake(threadId);
            const turnId = wakeTurnIdOf(`call.done:${callId}`);
            await waitUntil(() => reader.events().some(endedOf(turnId)));

            const events = reader.events();
            const started = indexOf(events, (event) => event.type === "turn-started" && event.turnId === turnId);
            const frames = events.flatMap((event, index) => (event.type === "frame" && event.turnId === turnId ? [index] : []));
            expect(events[started]).toMatchObject({ origin: "notification", openedAt: ANY_STRING });
            expect(indexOf(events, (event) => event.type === "item" && event.itemId === `call.done:${callId}` && event.state === "queued")).toBeLessThan(
                started,
            );
            expect(frames.length).toBeGreaterThan(0);
            expect(Math.min(...frames)).toBeGreaterThan(started);
            expect(Math.max(...frames)).toBeLessThan(indexOf(events, endedOf(turnId)));
            expect(events.find(endedOf(turnId))).toMatchObject({ outcome: "done", cursor: { turnId, frameOffset: -1 } });
        } finally {
            await reader.stop();
        }
    });

    it("gives two turns in order, and a read from the cursor at the end of the first gives the start of the second first", async () => {
        provider = scriptedModel([reply([text("First answer.")]), reply([text("Second answer.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            const first = await startTurn(threadId, "first question");
            await waitUntil(() => reader.events().some(endedOf(first)));
            await DBOS.retrieveWorkflow(first).getResult();
            const second = await startTurn(threadId, "second question");
            await waitUntil(() => reader.events().some(endedOf(second)));

            const events = reader.events();
            const turnEvents = events.flatMap((event) =>
                event.type === "turn-started" || event.type === "turn-ended" ? [`${event.type}:${event.turnId}`] : [],
            );
            expect(turnEvents).toEqual([`turn-started:${first}`, `turn-ended:${first}`, `turn-started:${second}`, `turn-ended:${second}`]);
            expect(events.find((event) => event.type === "turn-started" && event.turnId === first)).toMatchObject({ origin: "user" });
            const endOfFirst = indexOf(events, endedOf(first));
            expect(events.slice(0, endOfFirst).some((event) => event.type === "frame" && event.turnId === second)).toBe(false);

            const ended = events[endOfFirst];
            const again = threadReader(threadId, ended?.cursor);
            try {
                await waitUntil(() => again.events().some(endedOf(second)));
                expect(again.events().find((event) => event.type === "turn-started" || event.type === "frame")).toMatchObject({
                    type: "turn-started",
                    turnId: second,
                });
            } finally {
                await again.stop();
            }
        } finally {
            await reader.stop();
        }
    });

    it("gives the first turn of a new conversation live to a reader that opened the stream before the thread had a row", async () => {
        gateRunning = false;
        provider = scriptedModel([callTools(text("Looking."), toolCall("ng1", "gate", {})), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const threads = createThreadStore(rig.pool);
        const queries = spyOn(rig.pool, "query");
        const reader = threadReader(threadId);
        let atHook: { readonly thread: unknown; readonly records: unknown; readonly started: ThreadEvent | undefined } | undefined;
        // The hook runs before the turn stores its record or asks the model, and the turn waits for it.
        turnStarted = async () => {
            const startedEvent = () => reader.events().find((event) => event.type === "turn-started");
            await waitUntil(() => startedEvent() !== undefined, 2_000).catch(() => undefined);
            atHook = {
                thread: (await threads.getThread(threadId))._unsafeUnwrap(),
                records: await turnRecords(threadId),
                started: startedEvent(),
            };
        };
        try {
            // The reader asks for the claim the second time after the first answer, thus it found no turn before the open.
            const claimReads = () =>
                queries.mock.calls.filter(
                    ([sql, values]: unknown[]) =>
                        typeof sql === "string" && sql.startsWith("SELECT active_turn_id") && Array.isArray(values) && values[0] === threadId,
                );
            await waitUntil(() => claimReads().length >= 2, 2_000);
            expect((await threads.getThread(threadId))._unsafeUnwrap()).toBeNull();

            const turnId = await startTurn(threadId, "the first message");
            await waitUntil(() => gateRunning);
            expect(atHook).toMatchObject({ thread: { threadId, analysisId: ANALYSIS }, records: [], started: { turnId, origin: "user" } });
            // The turn waits for its gate, thus each event here is live.
            await waitUntil(() => reader.events().some((event) => event.type === "frame" && event.frame.type === "text-delta"), 1_500);
            expect(reader.events().some(endedOf(turnId))).toBe(false);

            openGate();
            await waitUntil(() => reader.events().some(endedOf(turnId)));
        } finally {
            turnStarted = undefined;
            queries.mockRestore();
            await reader.stop();
        }
    });

    it("continues from the cursor of a frame with the next frame and gives no frame twice", async () => {
        const words = Array.from({ length: 14 }, (_, n) => text(`w${n} `));
        provider = scriptedModel([reply(words)]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        let turnId = "";
        try {
            turnId = await startTurn(threadId, "many words");
            await waitUntil(() => reader.events().some(endedOf(turnId)));
        } finally {
            await reader.stop();
        }
        const frames = reader.events().filter((event) => event.type === "frame");
        expect(frames.length).toBeGreaterThan(11);

        const again = threadReader(threadId, frames[9]?.cursor);
        try {
            await waitUntil(() => again.events().some(endedOf(turnId)));
            const frameOf = (event: ThreadEvent): ChatFrame | string => (event.type === "frame" ? event.frame : event.type);
            const later = again.events().filter((event) => event.type === "frame" || event.type === "turn-started");
            expect(later.map(frameOf)).toEqual(frames.slice(10).map(frameOf));
        } finally {
            await again.stop();
        }
    });

    it("gives the running background items first, before the first turn event", async () => {
        provider = scriptedModel([reply([text("Hello.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const callId = `${threadId}:running`;
        (
            await insertCall(rig.pool, {
                callId,
                threadId,
                turnId: "turn-before",
                toolCallId: "tc-running",
                tool: "slow_lookup",
                identity: { executorId: "host-test", incarnation: "test" },
                leaseMs: 60_000,
            })
        )._unsafeUnwrap();
        const reader = threadReader(threadId);
        try {
            const turnId = await startTurn(threadId, "hello");
            await waitUntil(() => reader.events().some(endedOf(turnId)));

            expect(reader.events()[0]).toMatchObject({ type: "background-item", item: { id: callId, state: "running", actions: ["stop"] } });
            expect(indexOf(reader.events(), (event) => event.type === "turn-started")).toBeGreaterThan(0);
        } finally {
            await reader.stop();
            await rig.pool.query("UPDATE cortex_background_calls SET state = 'canceled' WHERE call_id = $1", [callId]);
        }
    });

    it("gives the taken state of a queued message after the frames of the request before the boundary", async () => {
        gateRunning = false;
        provider = scriptedModel([callTools(text("Let me wait."), toolCall("g1", "gate", {})), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            const turnId = await startTurn(threadId, "wait for the gate");
            await waitUntil(() => gateRunning);
            const messageId = randomUUID();
            const queued = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId, threadId, userInput: "and then?" });
            expect(queued).toMatchObject({ kind: "queued", turnId, itemId: messageId });
            openGate();
            await waitUntil(() => reader.events().some(endedOf(turnId)));

            const events = reader.events();
            const taken = indexOf(events, (event) => event.type === "item" && event.itemId === messageId && event.state === "taken");
            expect(events[taken]).toMatchObject({ turnId, step: ANY_STRING });
            expect(indexOf(events, (event) => event.type === "item" && event.itemId === messageId && event.state === "queued")).toBeLessThan(taken);
            const requestFrames = events.flatMap((event, index) =>
                event.type === "frame" &&
                ((event.frame.type === "text-delta" && event.frame.text.includes("wait")) || ("toolUseId" in event.frame && event.frame.toolUseId === "g1"))
                    ? [index]
                    : [],
            );
            expect(requestFrames.length).toBeGreaterThan(0);
            expect(Math.max(...requestFrames)).toBeLessThan(taken);
        } finally {
            await reader.stop();
        }
    });

    it("gives the promote of a call as running and its end as done with the summary", async () => {
        provider = scriptedModel([callTools(toolCall("bp1", "slow_lookup", { gene: "KRAS" })), reply([text("It runs.")]), reply([text("Seen.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            const turnId = await startTurn(threadId, "look up KRAS");
            await waitUntil(() => lookupStarted.has("bp1"));
            await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
            const callId = `${turnId}:bp1`;
            await waitUntil(() => reader.events().some((event) => event.type === "background-item" && event.item.id === callId));
            lookupGates.get("bp1")?.();
            await waitUntil(
                () => reader.events().some((event) => event.type === "background-item" && event.item.id === callId && event.item.state === "done"),
                15_000,
            );

            const states = reader.events().flatMap((event) => (event.type === "background-item" && event.item.id === callId ? [event.item] : []));
            expect(states[0]).toMatchObject({ state: "running", kind: "call", title: "slow_lookup", turnId });
            const detail1284: unknown = expect.stringContaining("1284");
            expect(states.at(-1)).toMatchObject({ state: "done", detail: detail1284, endedAt: ANY_STRING });
        } finally {
            await reader.stop();
        }
    });

    it("keeps the opener of a turn in its first request from a withdraw, and the turn answers it", async () => {
        let hung = false;
        let release: () => void = () => undefined;
        const controlled = controlledModel([
            async function* () {
                hung = true;
                await new Promise<void>((resolve) => (release = resolve));
                yield* textParts("The answer to the opener.");
            },
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const opener = randomUUID();
        const started = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: opener, threadId, userInput: "the opener" });
        if (started.kind !== "started") throw new Error("the turn did not start");
        await waitUntil(() => hung);

        expect(await turns.withdraw(threadId, opener)).toEqual({ kind: "not_new" });
        release();
        await DBOS.retrieveWorkflow(started.turnId).getResult();
        expect(textOf(await readAll(started.turnId))).toBe("The answer to the opener.");
    });

    it("gives the parts of a promoted call as call-part events, and a read from the first part gives the second", async () => {
        provider = scriptedModel([callTools(toolCall("pl1", "parts_lookup", {})), reply([text("It runs.")]), reply([text("Seen.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        const partsOf = (events: readonly ThreadEvent[]) =>
            events.flatMap((event) => (event.type === "call-part" && event.part.type === "data-file-reference" ? [event] : []));
        try {
            const turnId = await startTurn(threadId, "look it up");
            await waitUntil(() => lookupStarted.has("pl1"));
            await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "meanwhile" });
            const callId = `${turnId}:pl1`;
            await waitUntil(() => reader.events().some((event) => event.type === "background-item" && event.item.id === callId));
            lookupGates.get("pl1:1")?.();
            await waitUntil(() => partsOf(reader.events()).length === 1);
            const first = partsOf(reader.events())[0];
            lookupGates.get("pl1:2")?.();
            await waitUntil(() => partsOf(reader.events()).length === 2);

            expect(partsOf(reader.events()).map((event): unknown[] => [event.callId, event.part.type, Reflect.get(event.part, "id")])).toEqual([
                [callId, "data-file-reference", "pl1-part-1"],
                [callId, "data-file-reference", "pl1-part-2"],
            ]);
            const again = threadReader(threadId, first?.cursor);
            try {
                await waitUntil(() => partsOf(again.events()).length > 0);
                expect(partsOf(again.events())[0]?.part).toMatchObject({ id: "pl1-part-2" });
            } finally {
                await again.stop();
            }
        } finally {
            await reader.stop();
        }
    });

    it("gives a turn that ended between the read of the cursor and the open of the stream", async () => {
        provider = scriptedModel([reply([text("Earlier.")]), reply([text("Between.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const earlier = await startTurn(threadId, "earlier");
        await DBOS.retrieveWorkflow(earlier).getResult();

        const cursor = await turns.threadCursor(threadId);
        const between = await startTurn(threadId, "between");
        await DBOS.retrieveWorkflow(between).getResult();
        const reader = threadReader(threadId, cursor);
        try {
            await waitUntil(() => reader.events().some(endedOf(between)));
            expect(cursor).toMatchObject({ turnId: earlier, frameOffset: -1 });
            expect(reader.events().find((event) => event.type === "turn-started")).toMatchObject({ turnId: between });
        } finally {
            await reader.stop();
        }
    });

    it("gives the turn in flight from its start to a read from the cursor of the thread", async () => {
        gateRunning = false;
        provider = scriptedModel([reply([text("Earlier.")]), callTools(text("Looking."), toolCall("cg1", "gate", {})), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const earlier = await startTurn(threadId, "earlier");
        await DBOS.retrieveWorkflow(earlier).getResult();
        const running = await startTurn(threadId, "running");
        await waitUntil(() => gateRunning);
        await waitUntilAsync(async () => (await turnRecords(threadId)).length === 2);

        const cursor = await turns.threadCursor(threadId);
        const reader = threadReader(threadId, cursor);
        try {
            openGate();
            await waitUntil(() => reader.events().some(endedOf(running)));
            const events = reader.events();
            expect(cursor).toMatchObject({ turnId: earlier, frameOffset: -1 });
            expect(events.find((event) => event.type === "turn-started")).toMatchObject({ turnId: running });
            const text = events.flatMap((event) => (event.type === "frame" && event.frame.type === "text-delta" ? [event.frame.text] : [])).join("");
            expect(text).toContain("Looking.");
        } finally {
            await reader.stop();
        }
    });

    it("continues a turn with no record from a cursor inside it, with its next frame and no turn-started", async () => {
        let release: () => void = () => undefined;
        const controlled = controlledModel([
            async function* () {
                yield { type: "stream-start", warnings: [] };
                yield { type: "text-start", id: "t" };
                yield { type: "text-delta", id: "t", delta: "first " };
                await new Promise<void>((resolve) => (release = resolve));
                yield { type: "text-delta", id: "t", delta: "second" };
                yield { type: "text-end", id: "t" };
                yield FINISH_PART;
            },
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        const isText = (event: ThreadEvent): boolean => event.type === "frame" && event.frame.type === "text-delta";
        let turnId = "";
        let cursor: ThreadCursor | undefined;
        try {
            turnId = await startTurn(threadId, "a question");
            await waitUntil(() => reader.events().some(isText));
            // The opening of the turn lands before its first request, thus the test removes the record to read a turn with none.
            await rig.pool.query("DELETE FROM cortex_thread_turns WHERE thread_id = $1", [threadId]);
            cursor = reader.events().find(isText)?.cursor;
        } finally {
            await reader.stop();
        }
        const again = threadReader(threadId, cursor);
        try {
            release();
            await waitUntil(() => again.events().some(endedOf(turnId)));
            const first = again.events().find((event) => event.type === "turn-started" || event.type === "frame");
            expect(first).toMatchObject({ type: "frame", turnId, frame: { type: "text-delta", text: "second" } });
        } finally {
            await again.stop();
        }
    });

    it("starts a read with no cursor at the turn in flight, from its start", async () => {
        gateRunning = false;
        provider = scriptedModel([callTools(text("Looking."), toolCall("fg1", "gate", {})), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const turnId = await startTurn(threadId, "wait");
        await waitUntil(() => gateRunning);
        const reader = threadReader(threadId);
        try {
            await waitUntil(() => reader.events().some((event) => event.type === "turn-started"));
            openGate();
            await waitUntil(() => reader.events().some(endedOf(turnId)));
            const events = reader.events();
            expect(events.find((event) => event.type === "turn-started" || event.type === "frame")).toMatchObject({ type: "turn-started", turnId });
            const text = events.flatMap((event) => (event.type === "frame" && event.frame.type === "text-delta" ? [event.frame.text] : [])).join("");
            expect(text).toContain("Looking.");
        } finally {
            await reader.stop();
        }
    });

    it("withdraws a queued message with its item event, and keeps a taken message", async () => {
        gateRunning = false;
        provider = scriptedModel([callTools(toolCall("wg1", "gate", {})), reply([text("Done.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            const opener = randomUUID();
            const started = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: opener, threadId, userInput: "wait for the gate" });
            if (started.kind !== "started") throw new Error("the turn did not start");
            await waitUntil(() => gateRunning);
            const queued = randomUUID();
            await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: queued, threadId, userInput: "never mind" });

            expect(await turns.withdraw(threadId, queued)).toEqual({ kind: "withdrawn" });
            expect(await turns.withdraw(threadId, queued)).toEqual({ kind: "not_new" });
            const resent = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: queued, threadId, userInput: "never mind" });
            expect(resent).toMatchObject({ kind: "prepare_failed", cause: { message: "The host withdrew the message." } });
            expect(await turns.withdraw(threadId, opener)).toEqual({ kind: "not_new" });
            expect(await turns.withdraw(threadId, randomUUID())).toEqual({ kind: "not_found" });
            expect(await turns.withdraw(`${threadId}-other`, opener)).toEqual({ kind: "not_found" });
            openGate();
            await waitUntil(() => reader.events().some(endedOf(started.turnId)));

            const states = reader.events().flatMap((event) => (event.type === "item" && event.itemId === queued ? [event.state] : []));
            // An item event gives the state of the row when the reader reads it, thus a fast change can hide the state queued.
            expect(states.at(-1)).toBe("withdrawn");
            expect(states.every((state) => state === "queued" || state === "withdrawn")).toBe(true);
            expect(JSON.stringify(await transcriptOf(threadId))).not.toContain("never mind");
        } finally {
            await reader.stop();
        }
    });

    it("ends a turn that failed before its first write as failed, and a read from its end gives the later turn", async () => {
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([reply([text("Earlier answer.")]), reply([text("Later answer.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        // The earlier turn has a record, thus a read that does not take the cursor gives it again.
        const earlier = await startTurn(threadId, "an earlier question");
        await DBOS.retrieveWorkflow(earlier).getResult();
        // The agents of the test resolve no agent for a report thread, thus its turn fails before it writes anything.
        await rig.pool.query("UPDATE cortex_analysis_threads SET thread_type = 'report' WHERE thread_id = $1", [threadId]);
        const reader = threadReader(threadId);
        let ended: ThreadEvent | undefined;
        try {
            const callId = `${threadId}-fails`;
            (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
            await turns.background.wake(threadId);
            const failed = wakeTurnIdOf(`call.done:${callId}`);
            await waitUntil(() => reader.events().some(endedOf(failed)), 10_000);
            ended = reader.events().find(endedOf(failed));
            expect(ended).toMatchObject({ outcome: "failed" });
            expect(await turnRecords(threadId)).toHaveLength(1);
        } finally {
            await reader.stop();
        }

        await rig.pool.query("UPDATE cortex_analysis_threads SET thread_type = 'conversation', active_turn_id = NULL WHERE thread_id = $1", [threadId]);
        await rig.pool.query("UPDATE cortex_inbox_items SET state = 'withdrawn' WHERE thread_id = $1", [threadId]);
        const later = await startTurn(threadId, "a later question");
        await DBOS.retrieveWorkflow(later).getResult();
        const again = threadReader(threadId, ended?.cursor);
        try {
            await waitUntil(() => again.events().some(endedOf(later)));
            expect(again.events().find((event) => event.type === "turn-started")).toMatchObject({ turnId: later });
        } finally {
            await again.stop();
        }
    });

    it("gives the start of a turn before the take of its opener to a reader that reads on its fallback only", async () => {
        provider = scriptedModel([reply([text("Hello.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId, undefined, (options) =>
            readThread({ pool: rig.pool, kinds: defaultKindRegistry(), watches: createThreadWatches(), fallbackMs: 1_000 }, threadId, options),
        );
        try {
            // The reader reads on its fallback before the turn starts, thus its next read finds the claim and the take.
            await Bun.sleep(100);
            const messageId = randomUUID();
            const started = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId, threadId, userInput: "hello" });
            if (started.kind !== "started") throw new Error("the turn did not start");
            await DBOS.retrieveWorkflow(started.turnId).getResult();
            await waitUntil(() => reader.events().some(endedOf(started.turnId)), 10_000);

            const events = reader.events();
            const taken = indexOf(events, (event) => event.type === "item" && event.itemId === messageId && event.state === "taken");
            expect(taken).toBeGreaterThan(indexOf(events, (event) => event.type === "turn-started" && event.turnId === started.turnId));
        } finally {
            await reader.stop();
        }
    });

    // The bound of 100 ms comes from the thread-stream spec. A slow machine or a loaded Postgres can pass it, thus the
    // test can fail with no defect.
    it("wakes a reader of a second pool within 100 ms of the start of a turn", async () => {
        provider = scriptedModel([reply([text("Hello.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const otherPool = new Pool(rig.pool.options);
        const otherListener = createSignalListener(otherPool);
        const reader = threadReader(threadId, undefined, (options) =>
            readThread({ pool: otherPool, kinds: defaultKindRegistry(), watches: createThreadWatches(() => otherListener) }, threadId, options),
        );
        try {
            // The reader subscribes before the open, as a host does before it sends.
            await Bun.sleep(200);
            const opened = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "hello" });
            const openedAt = Date.now();
            if (opened.kind !== "started") throw new Error("the turn did not start");
            await waitUntil(() => reader.events().some((event) => event.type === "turn-started"));

            expect((reader.arrivalOf((event) => event.type === "turn-started") ?? Infinity) - openedAt).toBeLessThan(100);
            await waitUntil(() => reader.events().some(endedOf(opened.turnId)));
        } finally {
            await reader.stop();
            await otherListener.close();
            await otherPool.end();
        }
    });
});

describe("the hooks of the host at the start of a turn", () => {
    afterEach(() => {
        credentialReads = [];
    });

    it("starts a wake turn with a credential that an async function of the host gives after 10 ms, and calls the start hook", async () => {
        credentialAfterRestart = makeLocalAuth();
        credentialAsync = true;
        try {
            provider = scriptedModel([reply([text("Seen.")])]).provider;
            const threadId = `thread-${rig.nextWorkflowId()}`;
            await newThreadOf(threadId);
            const callId = `${threadId}-async`;
            (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
            await turns.background.wake(threadId);
            const turnId = wakeTurnIdOf(`call.done:${callId}`);

            expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({ status: "done" });
            expect(startedTurns.filter((turn) => turn.turnId === turnId)).toEqual([{ analysisId: ANALYSIS, threadId, turnId, origin: "notification" }]);
        } finally {
            credentialAsync = false;
        }
    });

    it("runs a wake turn after a restart as the person and the organization of the credential of the host", async () => {
        const seen: unknown[] = [];
        const scripted = scriptedModel([reply([text("Seen.")])], {
            resolveRequestHeaders: (session) => {
                seen.push({ user: session.identity.user, org: session.identity.org });
                return okAsync({});
            },
        });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        expect(turnCredentials.identityOf(threadId)).toBeUndefined();
        const callId = `${threadId}-restarted`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        const ofTheHost = { auth: makeLocalAuth(), identity: { user: "person-of-the-host", org: "org-7" } };
        credentialReads = [() => ofTheHost, () => ofTheHost];
        chatOwners.length = 0;
        await turns.background.wake(threadId);

        expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(wakeTurnIdOf(`call.done:${callId}`)).getResult()).toMatchObject({ status: "done" });
        expect(seen).toEqual([ofTheHost.identity]);
        expect(chatOwners).toEqual([{ kind: "user", orgId: "org-7", userId: "person-of-the-host", analysisId: ANALYSIS }]);
    });

    it("runs a wake turn with the credential of the host, and not with the credential of the last open in the cache", async () => {
        const fromHost = "token-of-the-host";
        credentialAfterRestart = Object.assign(makeLocalAuth(), { token: fromHost });
        credentialAsync = true;
        try {
            const scripted = scriptedModel([reply([text("Seen.")])], { resolveRequestHeaders: tokenHeaders });
            provider = scripted.provider;
            const threadId = `thread-${rig.nextWorkflowId()}`;
            await newThreadOf(threadId);
            turnCredentials.put(threadId, ofPerson(Object.assign(makeLocalAuth(), { token: "token-of-the-last-open" })));
            const callId = `${threadId}-cached`;
            (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
            await turns.background.wake(threadId);

            expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(wakeTurnIdOf(`call.done:${callId}`)).getResult()).toMatchObject({ status: "done" });
            expect(scripted.calls[0]?.headers?.[TOKEN_HEADER]).toBe(fromHost);
        } finally {
            credentialAsync = false;
            credentialAfterRestart = makeLocalAuth();
        }
    });

    it("keeps a thread waiting for a person when the async function of the host gives no credential", async () => {
        credentialAfterRestart = undefined;
        credentialAsync = true;
        try {
            const threadId = `thread-${rig.nextWorkflowId()}`;
            await newThreadOf(threadId);
            (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-none`)))._unsafeUnwrap();
            await turns.background.wake(threadId);

            expect(await waitsForPerson(threadId)).toBe(true);
        } finally {
            credentialAsync = false;
            credentialAfterRestart = makeLocalAuth();
        }
    });

    it("keeps a thread waiting for a person when the host gives no credential, also when the cache holds the one of the last open", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const ofTheLastOpen = makeLocalAuth();
        turnCredentials.put(threadId, ofPerson(ofTheLastOpen));
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-late`)))._unsafeUnwrap();
        credentialReads = [() => undefined];
        await turns.background.wake(threadId);

        expect(await waitsForPerson(threadId)).toBe(true);
        // A wake also reads while the turn of a person runs in the thread, and that turn needs the credential of its open.
        expect(turnCredentials.of({ threadId })).toBe(ofTheLastOpen);
    });

    it("starts a wake turn with the credential that a person puts while the host gives none", async () => {
        const scripted = scriptedModel([reply([text("Seen.")])], { resolveRequestHeaders: tokenHeaders });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const opened = Object.assign(makeLocalAuth(), { token: "token-of-the-open" });
        turnCredentials.put(threadId, ofPerson(Object.assign(makeLocalAuth(), { token: "token-of-an-earlier-open" })));
        const callId = `${threadId}-opened`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        credentialReads = [
            () => {
                turnCredentials.put(threadId, ofPerson(opened));
                return undefined;
            },
            () => ofPerson(opened),
        ];
        await turns.background.wake(threadId);

        expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(wakeTurnIdOf(`call.done:${callId}`)).getResult()).toMatchObject({ status: "done" });
        expect(scripted.calls[0]?.headers?.[TOKEN_HEADER]).toBe("token-of-the-open");
    });

    it.each([
        ["is gone", () => undefined],
        [
            "does not read",
            () => {
                throw new Error("the host lost its keys");
            },
        ],
        [
            "is refused by the host",
            () => {
                throw new CredentialRefused();
            },
        ],
    ])("refuses a wake turn whose credential %s after the claim, and holds its item", async (_name, secondRead) => {
        const scripted = scriptedModel([reply([text("Never sent.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const callId = `${threadId}-ended`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        credentialReads = [() => ofPerson(makeLocalAuth()), secondRead];
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${callId}`);

        expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({ status: "failed", code: TURN_START_REFUSED, opened: false });
        expect(scripted.calls).toEqual([]);
        expect(startedTurns.filter((turn) => turn.turnId === turnId)).toEqual([]);
        // The cache still holds the credential of the claim, thus no step that gives a session to the host may run.
        expect(((await DBOS.listWorkflowSteps(turnId)) ?? []).map((step) => step.name)).not.toContain("chat-turn.prepare");
        expect(await turnRecords(threadId)).toEqual([]);
        expect(await waitsForPerson(threadId)).toBe(true);
        const { rows } = await rig.pool.query<{ wake: boolean; state: string }>("SELECT wake, state FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        expect(rows).toEqual([{ wake: false, state: "new" }]);
    });

    const outage = (): never => {
        throw new HostOutage("the identity service restarts");
    };
    const wakeItemsOf = async (threadId: string): Promise<{ wake: boolean; state: string }[]> => {
        const { rows } = await rig.pool.query<{ wake: boolean; state: string }>("SELECT wake, state FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        return rows;
    };

    it("keeps the wake of an item during an outage of the host, and runs the turn with the credential that the host then gives", async () => {
        const scripted = scriptedModel([reply([text("Seen.")])], { resolveRequestHeaders: tokenHeaders });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        turnCredentials.put(threadId, ofPerson(Object.assign(makeLocalAuth(), { token: "token-of-the-last-open" })));
        const callId = `${threadId}-outage`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        credentialReads = [outage, outage, () => ofPerson(Object.assign(makeLocalAuth(), { token: "token-after-the-outage" }))];
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${callId}`);
        await waitUntil(() => credentialReads.length <= 1);

        expect(await waitsForPerson(threadId)).toBe(false);
        expect(await wakeItemsOf(threadId)).toEqual([{ wake: true, state: "new" }]);
        expect(startedTurns.filter((turn) => turn.turnId === turnId)).toEqual([]);
        expect(await turnRecords(threadId)).toEqual([]);
        expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({ status: "done" });
        expect(scripted.calls.map((call) => call.headers?.[TOKEN_HEADER])).toEqual(["token-after-the-outage"]);
    }, 30_000);

    it("goes on with the credential that a person puts while a wake turn waits out an outage of the host", async () => {
        const scripted = scriptedModel([reply([text("Seen.")])], { resolveRequestHeaders: tokenHeaders });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        turnCredentials.put(threadId, ofPerson(Object.assign(makeLocalAuth(), { token: "token-of-the-last-open" })));
        const callId = `${threadId}-resumed`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        credentialReads = Array.from({ length: 20 }, () => outage);
        await turns.background.wake(threadId);
        await waitUntil(() => credentialReads.length <= 18);
        turnCredentials.put(threadId, ofPerson(Object.assign(makeLocalAuth(), { token: "token-of-the-resume" })));

        const ended = DBOS.retrieveWorkflow<ChatTurnEnd>(wakeTurnIdOf(`call.done:${callId}`)).getResult();
        expect(await Promise.race([ended, Bun.sleep(12_000).then(() => "still waits")])).toMatchObject({ status: "done" });
        expect(scripted.calls.map((call) => call.headers?.[TOKEN_HEADER])).toEqual(["token-of-the-resume"]);
    }, 30_000);

    it("holds the item of a wake when the host gives no credential after an outage", async () => {
        const scripted = scriptedModel([reply([text("Never sent.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const callId = `${threadId}-gone`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        credentialReads = [outage, outage, () => undefined];
        await turns.background.wake(threadId);

        expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(wakeTurnIdOf(`call.done:${callId}`)).getResult()).toMatchObject({
            status: "failed",
            code: TURN_START_REFUSED,
        });
        expect(credentialReads).toEqual([]);
        expect(await waitsForPerson(threadId)).toBe(true);
        expect(await wakeItemsOf(threadId)).toEqual([{ wake: false, state: "new" }]);
        expect(scripted.calls).toEqual([]);
    }, 30_000);

    it("ends a wake turn that a person stops during an outage, and starts no turn for its other items", async () => {
        const scripted = scriptedModel([reply([text("Never sent.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-a`)))._unsafeUnwrap();
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-b`)))._unsafeUnwrap();
        credentialReads = Array.from({ length: 20 }, () => outage);
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${threadId}-a`);
        await waitUntil(() => credentialReads.length <= 18);
        await turns.stop(turnId);

        expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({
            status: "aborted",
            opened: false,
        });
        expect(await DBOS.getWorkflowStatus(wakeTurnIdOf(`call.done:${threadId}-b`))).toBeNull();
        expect(await waitsForPerson(threadId)).toBe(true);
        expect(await wakeItemsOf(threadId)).toEqual([
            { wake: false, state: "new" },
            { wake: false, state: "new" },
        ]);
        expect(scripted.calls).toEqual([]);
    }, 30_000);

    it("starts no turn for the other items when a different process stops a wake turn during an outage", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-a`)))._unsafeUnwrap();
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-b`)))._unsafeUnwrap();
        credentialReads = Array.from({ length: 20 }, () => outage);
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${threadId}-a`);
        await waitUntil(() => credentialReads.length <= 18);
        // The host of the turn goes away: its body leaves this process, and the workflow stays PENDING with no host here.
        await DBOS.cancelWorkflow(turnId);
        await executionLeft(turnId);
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1", [turnId]);

        await turns.stop(turnId);

        expect(await DBOS.getWorkflowStatus(wakeTurnIdOf(`call.done:${threadId}-b`))).toBeNull();
        expect(await waitsForPerson(threadId)).toBe(true);
        expect(await wakeItemsOf(threadId)).toEqual([
            { wake: false, state: "new" },
            { wake: false, state: "new" },
        ]);
    }, 30_000);

    it("holds the items of a waiting wake turn before its cancel, thus a wake during the stop finds none", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-a`)))._unsafeUnwrap();
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-b`)))._unsafeUnwrap();
        credentialReads = Array.from({ length: 20 }, () => outage);
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${threadId}-a`);
        await waitUntil(() => credentialReads.length <= 18);
        await DBOS.cancelWorkflow(turnId);
        await executionLeft(turnId);
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1", [turnId]);
        const cancel = DBOS.cancelWorkflow.bind(DBOS);
        let atCancel: { wake: boolean; state: string }[] = [];
        let queued = "";
        const spy = spyOn(DBOS, "cancelWorkflow").mockImplementation(async (id, options) => {
            if (id === turnId) {
                atCancel = await wakeItemsOf(threadId);
                const sent = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "still there?" });
                if (sent.kind === "queued") queued = sent.itemId;
            }
            await cancel(id, options);
        });
        try {
            await turns.stop(turnId);

            expect(atCancel.map((item) => item.wake)).toEqual([false, false]);
            // The message came after the hold, thus it opens the next turn.
            expect((await DBOS.getWorkflowStatus(wakeTurnIdOf(queued)))?.status).toBe("PENDING");
        } finally {
            spy.mockRestore();
            if (queued !== "") {
                await turns.stop(wakeTurnIdOf(queued));
                // The stop does not wait for the body, and a body that still runs builds its agent in the next test.
                await executionLeft(wakeTurnIdOf(queued));
            }
        }
    }, 30_000);

    it("keeps a waiting wake turn when its items cannot be held at the stop, and a second stop ends it", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const callId = `${threadId}-kept`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        credentialReads = Array.from({ length: 20 }, () => outage);
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${callId}`);
        await waitUntil(() => credentialReads.length <= 18);
        await DBOS.cancelWorkflow(turnId);
        await executionLeft(turnId);
        await rig.pool.query("UPDATE dbos.workflow_status SET status = 'PENDING' WHERE workflow_uuid = $1", [turnId]);
        transactionsFail = true;
        try {
            await expect(turns.stop(turnId)).rejects.toThrow();
        } finally {
            transactionsFail = false;
        }
        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("PENDING");
        expect(await wakeItemsOf(threadId)).toEqual([{ wake: true, state: "new" }]);

        await turns.stop(turnId);
        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("CANCELLED");
        expect(await waitsForPerson(threadId)).toBe(true);
    }, 30_000);

    it("ends a recovered turn that a person stops during an outage, and builds no agent for it", async () => {
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([callTools(toolCall("c1", "crash_after", {})), reply([text("Never sent.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        const ended = executionLeft(turnId).then(() => {
            turnCredentials.drop(threadId);
            credentialReads = Array.from({ length: 20 }, () => outage);
        });
        await recoverAtCrashPoint(turnId, () => parkedWrite, { ended });
        await waitUntil(() => credentialReads.length < 20);
        const builds = catalogService.failures;
        catalogService.down = true;
        try {
            await turns.stop(turnId);
            await waitUntilAsync(async () => (await turnRecords(threadId))[0]?.status === "aborted");
            await executionLeft(turnId);

            expect(catalogService.failures).toBe(builds);
            expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("CANCELLED");
        } finally {
            catalogService.down = false;
            credentialReads = [];
        }
    }, 30_000);

    it("ends a waiting wake turn that a different process cancels", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const callId = `${threadId}-canceled`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        credentialReads = Array.from({ length: 20 }, () => outage);
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${callId}`);
        await waitUntil(() => credentialReads.length <= 18);
        await DBOS.cancelWorkflow(turnId);

        await executionLeft(turnId);
        expect((await DBOS.getWorkflowStatus(turnId))?.status).toBe("CANCELLED");
        expect(startedTurns.filter((turn) => turn.turnId === turnId)).toEqual([]);
        expect(await wakeItemsOf(threadId)).toEqual([{ wake: true, state: "new" }]);
    }, 30_000);

    it("finishes the turn of a person that a recovery runs during an outage, with no resume", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([callTools(toolCall("c1", "crash_after", {})), reply([text("after the outage")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        credentialAsync = true;
        try {
            const ended = executionLeft(turnId).then(() => {
                turnCredentials.drop(threadId);
                credentialReads = [outage];
            });
            const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended });
            const end = await Promise.race([handle.getResult(), Bun.sleep(15_000).then(() => "still waits")]);

            expect(end).toMatchObject({ status: "done" });
            expect((await readAll(turnId)).filter((frame) => frame.type === "data-pause")).toEqual([]);
        } finally {
            credentialAsync = false;
        }
    }, 30_000);

    it("starts the turn of a person when the start hook answers after an outage", async () => {
        provider = scriptedModel([reply([text("Hello.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        let calls = 0;
        turnStarted = () => {
            calls += 1;
            return calls === 1 ? Promise.reject(new HostOutage("the identity service restarts")) : Promise.resolve();
        };
        try {
            const turnId = await startTurn(threadId);

            expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({ status: "done" });
            expect(calls).toBe(2);
            const { rows } = await rig.pool.query<{ state: string }>("SELECT state FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
            expect(rows).toEqual([{ state: "taken" }]);
        } finally {
            turnStarted = undefined;
        }
    }, 30_000);

    it("withdraws the message of a turn that a person stops during an outage of the start hook", async () => {
        const scripted = scriptedModel([reply([text("Never sent.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        let calls = 0;
        turnStarted = () => {
            calls += 1;
            return Promise.reject(new HostOutage("the identity service restarts"));
        };
        try {
            const turnId = await startTurn(threadId);
            await waitUntil(() => calls > 0);
            await turns.stop(turnId);

            expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({ status: "aborted", opened: false });
            const { rows } = await rig.pool.query<{ state: string; withdrawn_cause: string }>(
                "SELECT state, withdrawn_cause FROM cortex_inbox_items WHERE thread_id = $1",
                [threadId],
            );
            expect(rows).toEqual([{ state: "withdrawn", withdrawn_cause: "stop" }]);
            expect(scripted.calls).toEqual([]);
        } finally {
            turnStarted = undefined;
        }
    }, 30_000);

    it("does not refuse a wake turn that started when the host gives no credential to its recovery", async () => {
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([callTools(toolCall("wr1", "crash_after", {})), reply([text("Done after the crash.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const callId = `${threadId}-recovered`;
        (await putItem(rig.pool, doneItemOf(threadId, callId)))._unsafeUnwrap();
        await turns.background.wake(threadId);
        const turnId = wakeTurnIdOf(`call.done:${callId}`);
        await waitUntil(() => parkedWrite);

        credentialReads = [() => undefined];
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        expect(await handle.getResult()).toMatchObject({ status: "done" });
        expect(credentialReads).toEqual([]);
    });

    it("holds each wake item of a thread whose wake turn the start hook refuses", async () => {
        credentialAfterRestart = makeLocalAuth();
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        refuseTurnStart = true;
        try {
            (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-a`)))._unsafeUnwrap();
            (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-b`)))._unsafeUnwrap();
            await turns.background.wake(threadId);
            await DBOS.retrieveWorkflow(wakeTurnIdOf(`call.done:${threadId}-a`)).getResult();

            const { rows } = await rig.pool.query<{ wake: boolean; state: string }>("SELECT wake, state FROM cortex_inbox_items WHERE thread_id = $1", [
                threadId,
            ]);
            expect(rows).toEqual([
                { wake: false, state: "new" },
                { wake: false, state: "new" },
            ]);
        } finally {
            refuseTurnStart = false;
        }
    });

    it("calls the start hook again in the recovery of a turn", async () => {
        toolRuns = 0;
        parkedWrite = false;
        credentialAfterRestart = makeLocalAuth();
        provider = scriptedModel([callTools(toolCall("hc1", "crash_after", {})), reply([text("Done after the crash.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId);
        await waitUntil(() => parkedWrite);
        const handle = await recoverAtCrashPoint(turnId, () => parkedWrite, { ended: executionLeft(turnId) });
        await handle.getResult();

        expect(await turnRecords(threadId)).toEqual([{ status: "done", reason: null }]);
        // The hook runs at least once for each process that runs the turn.
        expect(startedTurns.filter((turn) => turn.turnId === turnId).length).toBeGreaterThanOrEqual(2);
    });

    it("fails a turn that the start hook refuses, before its open, and takes its message out of the inbox", async () => {
        provider = scriptedModel([reply([text("Never sent.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        refuseTurnStart = true;
        try {
            const messageId = randomUUID();
            const started = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId, threadId, userInput: "hello" });
            if (started.kind !== "started") throw new Error("the turn did not start");

            expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(started.turnId).getResult()).toMatchObject({
                status: "failed",
                code: TURN_START_REFUSED,
                opened: false,
            });
            expect(await turnRecords(threadId)).toEqual([]);
            expect((await rig.pool.query<{ state: string }>("SELECT state FROM cortex_inbox_items WHERE item_id = $1", [messageId])).rows).toEqual([
                { state: "withdrawn" },
            ]);
            expect((await readAll(started.turnId)).at(-1)).toMatchObject({ type: "error", reason: TURN_START_REFUSED });
        } finally {
            refuseTurnStart = false;
        }
    });
});

describe("the credential of a sub-agent child", () => {
    it("runs the child as the person and the organization of the credential that the host gives", async () => {
        const seen: unknown[] = [];
        const ofTheHost = { auth: makeLocalAuth(), identity: { user: "person-of-the-host", org: "org-7" } };
        dropCredentialBeforeChild = true;
        credentialReads = [() => ofTheHost];
        try {
            childProvider = scriptedModel([reply([text("a report")])], {
                resolveRequestHeaders: (session) => {
                    seen.push({ user: session.identity.user, org: session.identity.org });
                    return okAsync({});
                },
            }).provider;
            provider = scriptedModel([callTools(toolCall("cr0", "research", { brief: "read" })), reply([text("Done.")])]).provider;
            const turnId = await startTurn(`thread-${rig.nextWorkflowId()}`);

            expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({ status: "done" });
            expect(seen).toEqual([ofTheHost.identity]);
        } finally {
            dropCredentialBeforeChild = false;
            credentialReads = [];
        }
    });

    it("reads the credential from an async function of the host when the cache of its process holds none", async () => {
        credentialAfterRestart = makeLocalAuth();
        credentialAsync = true;
        dropCredentialBeforeChild = true;
        // The model request of the child comes before a slow answer, unless the child waits for the answer.
        credentialDelayMs = 500;
        try {
            childProvider = scriptedModel([reply([text("a report with the credential")])]).provider;
            provider = scriptedModel([callTools(toolCall("cr1", "research", { brief: "read" })), reply([text("Done.")])]).provider;
            const threadId = `thread-${rig.nextWorkflowId()}`;

            const turnId = await startTurn(threadId);

            expect(await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult()).toMatchObject({ status: "done" });
            expect(JSON.stringify(await readAll(turnId))).not.toContain("data-pause");
        } finally {
            credentialAsync = false;
            dropCredentialBeforeChild = false;
            credentialDelayMs = 10;
        }
    });

    it("sends the model request of the child after an outage of the host, with no resume", async () => {
        credentialAfterRestart = makeLocalAuth();
        credentialAsync = true;
        dropCredentialBeforeChild = true;
        credentialReads = [
            () => {
                throw new HostOutage("the identity service restarts");
            },
        ];
        try {
            childProvider = scriptedModel([reply([text("a report after the outage")])]).provider;
            provider = scriptedModel([callTools(toolCall("cr2", "pausing_research", { brief: "read" })), reply([text("Done.")])]).provider;
            const threadId = `thread-${rig.nextWorkflowId()}`;

            const turnId = await startTurn(threadId);
            const end = await Promise.race([DBOS.retrieveWorkflow(turnId).getResult(), Bun.sleep(15_000).then(() => "still waits")]);

            expect(end).toMatchObject({ status: "done" });
            expect(credentialReads).toEqual([]);
            expect(JSON.stringify(await readAll(turnId))).not.toContain("data-pause");
        } finally {
            credentialAsync = false;
            dropCredentialBeforeChild = false;
            credentialReads = [];
        }
    }, 30_000);
});

/** A turn whose first request gave a part of its text and then waits. The next request gives the whole answer. */
async function turnWithTextInFlight() {
    let streaming = false;
    const controlled = controlledModel([
        async function* (call) {
            yield { type: "stream-start", warnings: [] };
            yield { type: "text-start", id: "t" };
            yield { type: "text-delta", id: "t", delta: "A partial answer" };
            streaming = true;
            await new Promise<void>((resolve) => call.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
        },
        () => textParts("The whole answer."),
    ]);
    provider = controlled.provider;
    const threadId = `thread-${rig.nextWorkflowId()}`;

    const turnId = await startTurn(threadId, "first question");
    await waitUntil(() => streaming);
    return { controlled, threadId, turnId };
}

describe("the interrupt of a model request", () => {
    it("gives sent for a turn that a different process runs", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const turnId = `remote-${rig.nextWorkflowId()}`;
        await DBOS.startWorkflow(standInTurn, { workflowID: turnId })({ threadId });
        try {
            expect(await turns.interrupt(turnId)).toEqual({ kind: "no_request" });
            (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-remote`)))._unsafeUnwrap();
            expect(await turns.interrupt(turnId)).toEqual({ kind: "sent" });
        } finally {
            await DBOS.cancelWorkflow(turnId);
        }
    });

    it("finds no request after the request failed", async () => {
        let failed = false;
        const controlled = controlledModel([
            async function* () {
                yield { type: "stream-start", warnings: [] };
                yield { type: "text-start", id: "t" };
                yield { type: "text-delta", id: "t", delta: "A partial answer" };
                failed = true;
                await Promise.reject(unavailable());
            },
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => failed);
        await pausedWorkOf(turnId);
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "send it now" });

        expect(await turns.interrupt(turnId)).toEqual({ kind: "no_request" });
        await turns.stop(turnId);
    }, 30_000);

    it("finds no request that can stop after the request gave its finish part", async () => {
        let finished = false;
        let release: () => void = () => undefined;
        const controlled = controlledModel([
            async function* () {
                yield* textParts("The whole answer.");
                finished = true;
                await new Promise<void>((resolve) => (release = resolve));
            },
            () => textParts("Seen."),
        ]);
        provider = controlled.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "first question");
        await waitUntil(() => finished);
        await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "and then?" });

        expect(await turns.interrupt(turnId)).toEqual({ kind: "no_request" });
        release();
        await DBOS.retrieveWorkflow(turnId).getResult();
        expect(textPartsOf(foldedAssistantOf(await readAll(turnId)))).toContain("The whole answer.");
    });

    it("stops a request with text in flight, removes its text, and sends the request again with the message, in one recorded step", async () => {
        const { controlled, threadId, turnId } = await turnWithTextInFlight();
        expect(await turns.interrupt(turnId)).toEqual({ kind: "no_request" });
        const queued = await turns.open(sessionWithSecret(), { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "send it now" });
        expect(queued.kind).toBe("queued");
        expect(await turns.interrupt(turnId)).toEqual({ kind: "interrupted" });
        await DBOS.retrieveWorkflow(turnId).getResult();

        expect(controlled.calls).toHaveLength(2);
        expect(promptTexts(controlled.calls[1]).at(-1)).toBe("user:send it now");
        const steps = (await DBOS.listWorkflowSteps(turnId)) ?? [];
        expect(steps.filter((step) => step.name === "conversation-agent.model")).toHaveLength(1);
        const frames = await readAll(turnId);
        expect(frames.some((frame) => frame.type === "text-superseded" && frame.length === "A partial answer".length)).toBe(true);
        expect(textPartsOf(foldedAssistantOf(frames))).toBe("The whole answer.");
        const stored = await transcriptOf(threadId);
        expect(shapeOf(stored)).toEqual([
            ["user", "first question"],
            ["user", "send it now"],
            ["assistant", "The whole answer."],
        ]);
        expect(await turns.interrupt(turnId)).toEqual({ kind: "not_found" });
    });
});

describe("a view of a file that the person cannot read", () => {
    const view = ViewTurnReferenceSchema.parse({
        kind: "view",
        version: 1,
        active: { tab: "tab-1", view: { kind: "table", source: { path: "/project/drive-1/de.csv" }, table: { search: "ISG15" } } },
        screen: { theme: "light", width: 900, height: 600 },
    });
    const run = { kind: "run", runId: "run-7f3a" } as const;

    /** What a reader of the thread gets: the frames of the turn, and the transcript after a reload. */
    const shownIn = async (threadId: string, turnId: string): Promise<string> => JSON.stringify([await readAll(turnId), await transcriptOf(threadId)]);

    it("reaches no reader of the thread from the message that opens a turn", async () => {
        provider = scriptedModel([reply([text("I cannot see it.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const message = { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "is this right?", references: [view, run] };
        const started = await turns.open(sessionWithSecret(), message);
        if (started.kind !== "started") throw new Error(`the turn did not start: ${started.kind}`);

        const shown = await shownIn(threadId, started.turnId);
        expect(shown).toContain(run.runId);
        expect(shown).not.toContain("ISG15");
    });

    it("is withheld in the request after an interrupt", async () => {
        const { controlled, threadId, turnId } = await turnWithTextInFlight();
        const message = { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "send it now", references: [view, run] };
        expect((await turns.open(sessionWithSecret(), message)).kind).toBe("queued");
        expect(await turns.interrupt(turnId)).toEqual({ kind: "interrupted" });
        expect(await DBOS.retrieveWorkflow(turnId).getResult()).toMatchObject({ status: "done" });

        const [asked, attached, withheld] = promptTexts(controlled.calls[1]).slice(-3);
        expect([asked, withheld]).toEqual(["user:send it now", `user:${WITHHELD_VIEW}`]);
        expect(attached).toContain(run.runId);
        const shown = await shownIn(threadId, turnId);
        expect(shown).toContain(run.runId);
        expect(shown).not.toContain("ISG15");
    });

    it("is withheld in the turn that its waiting message opens", async () => {
        credentialAfterRestart = makeLocalAuth();
        const scripted = scriptedModel([reply([text("I cannot see it.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const item = defaultKindRegistry().itemOf("user.message", {
            threadId,
            source: "user",
            payload: { messageId: `${threadId}-m1`, text: "and this one?", references: [view, run] },
        });
        (await putItem(rig.pool, item))._unsafeUnwrap();

        await turns.background.wake(threadId);
        expect(await DBOS.retrieveWorkflow(wakeTurnIdOf(item.id)).getResult()).toMatchObject({ status: "done" });

        const texts = promptTexts(scripted.calls[0]);
        expect(texts).toContain("user:and this one?");
        expect(texts).toContain(`user:${WITHHELD_VIEW}`);
        expect(texts.join("\n")).not.toContain("ISG15");
        const shown = await shownIn(threadId, wakeTurnIdOf(item.id));
        expect(shown).toContain(run.runId);
        expect(shown).not.toContain("ISG15");
    });
});

describe("the background item of a listed call", () => {
    it("gives the deadline of a call in the work list", async () => {
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const callId = `${threadId}:deadline`;
        const deadline = new Date(Date.now() + 3_600_000);
        (
            await insertCall(rig.pool, {
                callId,
                threadId,
                turnId: "turn-before",
                toolCallId: "tc-deadline",
                tool: "slow_lookup",
                identity: { executorId: "host-test", incarnation: "test" },
                leaseMs: 60_000,
                deadlineAt: deadline,
            })
        )._unsafeUnwrap();
        try {
            const listed = (await work.list(ANALYSIS)).find((item) => item.workId === callId);
            expect(listed?.call).toMatchObject({ state: "running", deadlineAt: deadline.toISOString(), actions: ["stop"] });
        } finally {
            await rig.pool.query("UPDATE cortex_background_calls SET state = 'canceled' WHERE call_id = $1", [callId]);
        }
    });
});

describe("the attention of a thread", () => {
    it("gives results for a held wake item, in the stream and in the work, and a message of a person clears them", async () => {
        credentialAfterRestart = undefined;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-held`)))._unsafeUnwrap();
            await turns.background.wake(threadId);

            const attention = await turns.attentionOf(threadId);
            expect(attention).toMatchObject({ reason: "results", what: "slow_lookup finished" });
            expect((await work.attention(ANALYSIS)).find((entry) => entry.threadId === threadId)?.attention).toEqual(attention ?? undefined);
            await waitUntil(() => reader.events().some((event) => event.type === "attention" && event.attention?.reason === "results"));

            credentialAfterRestart = makeLocalAuth();
            provider = scriptedModel([reply([text("Seen.")])]).provider;
            const turnId = await startTurn(threadId, "what happened?");
            await DBOS.retrieveWorkflow(turnId).getResult();
            expect(await turns.attentionOf(threadId)).toBeNull();
            await waitUntil(() => reader.events().some((event) => event.type === "attention" && event.attention === null));
        } finally {
            credentialAfterRestart = makeLocalAuth();
            await reader.stop();
        }
    });

    it("gives approval for a turn that pauses on its credential, with the cause", async () => {
        const scripted = scriptedModel([reply([text("never")])], {
            resolveRequestHeaders: () => errAsync({ reason: "the passport expired", suspend: false, credential: true }),
        });
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(threadId);
        const reader = threadReader(threadId);
        try {
            const turnId = await startTurn(threadId);
            await pausedWorkOf(turnId);

            expect(await turns.attentionOf(threadId)).toMatchObject({ reason: "approval", what: "credential" });
            await waitUntil(() => reader.events().some((event) => event.type === "attention" && event.attention?.reason === "approval"));
            await turns.stop(turnId);
        } finally {
            await reader.stop();
        }
    }, 30_000);
});

describe("the open ask of a run agent", () => {
    it("is the attention of the thread of its run agent, and not of the chat that launched the run", async () => {
        const runId = randomUUID();
        const launcher = `thread-${rig.nextWorkflowId()}`;
        await newThreadOf(launcher);
        unwrapOrThrow(await insertRun(rig.pool, { runId, analysisId: ANALYSIS, planId: null, workflowName: "executeAnalysis" }));
        unwrapOrThrow(await withTransaction(rig.pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId: ANALYSIS, userId: "user-1" })));
        unwrapOrThrow(await subscribeThread(rig.pool, { runId, threadId: launcher, mode: "wake" }));
        const runThreadId = runAgentThreadIdOf(runId);
        const detail = { question: "Keep C3?", options: [] };
        await rig.pool.query(
            "UPDATE cortex_analysis_threads SET pending_ask_id = $2, pending_ask_question = 'Keep C3?', pending_ask_detail = $3::jsonb WHERE thread_id = $1",
            [runThreadId, `${runThreadId}:call-1`, JSON.stringify(detail)],
        );

        expect(await turns.attentionOf(runThreadId)).toMatchObject({ reason: "approval", what: "Keep C3?", workId: runId });
        expect(await turns.attentionOf(launcher)).toBeNull();
    });
});

describe("a message of a chat turn workflow to a run agent", () => {
    const WORDS = "make the cutoff looser, my boss wants more genes";

    async function runWithAgent(): Promise<string> {
        const runId = randomUUID();
        unwrapOrThrow(await insertRun(rig.pool, { runId, analysisId: ANALYSIS, planId: null, workflowName: "executeAnalysis" }));
        unwrapOrThrow(await withTransaction(rig.pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId: ANALYSIS, userId: "user-1" })));
        return runId;
    }

    const sends = (runId: string, message: string): ScriptStep =>
        callTools(toolCall(`send-${randomUUID()}`, "send_to_agent", { to: runAgentHandleOf(runId), message }));

    async function payloadsOf(runId: string): Promise<ItemPayload[]> {
        const { rows } = await rig.pool.query<{ payload: ItemPayload }>("SELECT payload FROM cortex_inbox_items WHERE thread_id = $1 ORDER BY seq", [
            runAgentThreadIdOf(runId),
        ]);
        return rows.map((row) => row.payload);
    }

    async function arrivalOf(messageId: string): Promise<string> {
        const { rows } = await rig.pool.query<{ created_at: Date }>("SELECT created_at FROM cortex_inbox_items WHERE item_id = $1", [messageId]);
        return z.date().parse(rows[0]?.created_at).toISOString();
    }

    it("carries the mark of the message that opened the turn, one time for two sends, and no word of the person", async () => {
        const runId = await runWithAgent();
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const messageId = randomUUID();
        provider = scriptedModel([
            sends(runId, "Use FDR 0.1 for the enrichment."),
            sends(runId, "Also use it for the volcano plot."),
            reply([text("Sent.")]),
        ]).provider;

        const started = await turns.open(secondPerson(), { analysisId: ANALYSIS, messageId, threadId, userInput: WORDS });
        if (started.kind !== "started") throw new Error(`the turn did not start: ${started.kind}`);
        await DBOS.retrieveWorkflow(started.turnId).getResult();

        const mark = { messageId, userId: "user-2", at: await arrivalOf(messageId) };
        const payloads = await payloadsOf(runId);
        expect(payloads.map((payload) => [payload.text, payload.person])).toEqual([
            ["Use FDR 0.1 for the enrichment.", mark],
            ["Also use it for the volcano plot.", mark],
        ]);
        expect(JSON.stringify(payloads)).not.toContain("my boss");
        expect(unwrapOrThrow(await personMessagesOf(rig.pool, runId))).toEqual([mark]);
        const items = unwrapOrThrow(await takeItems(rig.pool, runAgentThreadIdOf(runId), { turnId: "turn-of-the-run-agent", step: "opening" }));
        const seen = JSON.stringify(renderItems(defaultKindRegistry(), items));
        expect(seen).toContain("Use FDR 0.1 for the enrichment.");
        expect(seen).not.toContain(messageId);
        expect(seen).not.toContain("user-2");
        expect(seen).not.toContain(mark.at);
    });

    it("carries the mark of a question after the run", async () => {
        const runId = await runWithAgent();
        await rig.pool.query("UPDATE cortex_runs SET status = 'completed', completed_at = now() WHERE run_id = $1", [runId]);
        await rig.pool.query("UPDATE cortex_analysis_threads SET run_outcome = 'produced' WHERE thread_id = $1", [runAgentThreadIdOf(runId)]);
        const messageId = randomUUID();
        provider = scriptedModel([sends(runId, "Why did T2S1 use a lower threshold?"), reply([text("Asked.")])]).provider;

        const started = await turns.open(sessionWithSecret(), {
            analysisId: ANALYSIS,
            messageId,
            threadId: `thread-${rig.nextWorkflowId()}`,
            userInput: "why is the threshold so low?",
        });
        if (started.kind !== "started") throw new Error(`the turn did not start: ${started.kind}`);
        await DBOS.retrieveWorkflow(started.turnId).getResult();

        expect(unwrapOrThrow(await personMessagesOf(rig.pool, runId))).toEqual([{ messageId, userId: "user-1", at: await arrivalOf(messageId) }]);
    });

    it("carries no mark when a notification started the turn, also after an earlier message of the person and with a mark in the input of the tool", async () => {
        credentialAfterRestart = makeLocalAuth();
        const runId = await runWithAgent();
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const person = { messageId: "forged", userId: "user-2", at: "2026-01-01T10:00:00.000Z" };
        const forged = callTools(toolCall("send-forged", "send_to_agent", { to: runAgentHandleOf(runId), message: "The lookup ended.", person }));
        provider = scriptedModel([reply([text("I wait for the lookup.")]), forged, reply([text("Told the run.")])]).provider;
        await DBOS.retrieveWorkflow(await startTurn(threadId, WORDS)).getResult();
        (await putItem(rig.pool, doneItemOf(threadId, `${threadId}-lookup`)))._unsafeUnwrap();

        await turns.background.wake(threadId);
        await wakeTurnEnded(threadId);

        const payloads = await payloadsOf(runId);
        expect(payloads.map((payload) => payload.text)).toEqual(["The lookup ended."]);
        expect(payloads[0]).not.toHaveProperty("person");
        expect(unwrapOrThrow(await personMessagesOf(rig.pool, runId))).toEqual([]);
    });
});

/** The text of each stored user row of a thread that a person wrote, in order. */
function rowsOfModel(groups: readonly (readonly { readonly message: { readonly role: string; readonly content: unknown } }[])[]): string[] {
    return groups.flat().flatMap((row) => {
        if (row.message.role !== "user") return [];
        const content = row.message.content;
        const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
        return text.startsWith("[") || text.startsWith("This is a system") || text.length === 0 ? [] : [`user:${text}`];
    });
}

describe("start_agent with a planner in a chat turn workflow", () => {
    const candidate = {
        title: "DE plan",
        analytical_narrative: "One DE step answers the question directly.",
        created_at: "2025-01-01T00:00:00Z",
        steps: [
            {
                id: "T1S1",
                name: "Differential expression",
                track: "T1",
                step_type: "analysis",
                question: "Which genes are differentially expressed between the two conditions?",
                acceptance_criteria: ["A ranked DE table is produced."],
                depends_on: [],
                agent: "analyst",
                packages: [],
            },
        ],
    };

    async function seedAnalysis(): Promise<void> {
        const now = new Date().toISOString();
        await rig.pool.query(
            "INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', $2, $2) ON CONFLICT DO NOTHING",
            [ANALYSIS, now],
        );
    }

    /** The input of a `start_agent` call that starts a planner. */
    const planStart = (request: string) => ({ role: "planner", brief: `Plan this: ${request}`, request });

    /** The text of the tool results of a thread, as the stored history holds them. */
    async function toolResultsOf(threadId: string): Promise<string> {
        const messages = (await createThreadHistory(rig.pool).loadRecent(threadId))._unsafeUnwrap();
        return JSON.stringify(messages.filter((message) => message.role === "tool"));
    }

    it("runs the planner in the call for a turn from before the instances, and the child ends", async () => {
        await seedAnalysis();
        plannerProvider = scriptedModel([
            callTools(toolCall("s1", "submit", { plan: candidate, runner_brief: { goal: "Compare the groups.", matters: [], limits: [], latitude: "fixed" } })),
        ]).provider;
        provider = scriptedModel([callTools(toolCall("p1", "start_agent", planStart("Which genes differ?"))), reply([text("Planned.")])]).provider;
        const realPatch = DBOS.patch.bind(DBOS);
        // A patch that gives false makes the body run the calls of a turn from before the agent instances.
        const patch = spyOn(DBOS, "patch").mockImplementation((name) => (name === AGENT_INSTANCES_PATCH ? Promise.resolve(false) : realPatch(name)));
        try {
            const threadId = `thread-${rig.nextWorkflowId()}`;
            const turnId = await startTurn(threadId, "plan it");

            expect((await turns.outcome(turnId))?.status).toBe("done");
            expect((await DBOS.getWorkflowStatus(`${turnId}-p1`))?.status).toBe("SUCCESS");
            const results = await toolResultsOf(threadId);
            expect(results).toContain("plan_complete");
            expect(results).not.toContain('\\"from\\"');
            const { rows } = await rig.pool.query("SELECT 1 FROM cortex_analysis_threads WHERE parent_thread_id = $1", [threadId]);
            expect(rows).toEqual([]);
        } finally {
            patch.mockRestore();
        }
    });

    it("starts a planner for each of two calls of one reply, numbered in the order of the calls", async () => {
        await seedAnalysis();
        let releasePlanners: () => void = () => undefined;
        const released = new Promise<void>((resolve) => (releasePlanners = resolve));
        plannerProvider = scriptedModel([
            async () => {
                await released;
                return callTools(
                    toolCall("s1", "submit", { plan: candidate, runner_brief: { goal: "Compare the groups.", matters: [], limits: [], latitude: "fixed" } }),
                );
            },
            async () => {
                await released;
                return callTools(
                    toolCall("s2", "submit", { plan: candidate, runner_brief: { goal: "Compare the groups.", matters: [], limits: [], latitude: "fixed" } }),
                );
            },
        ]).provider;
        provider = scriptedModel([
            callTools(toolCall("p1", "start_agent", planStart("Which genes differ?")), toolCall("p2", "start_agent", planStart("Which pathways differ?"))),
            reply([text("The planners work.")]),
            reply([text("The plans are ready.")]),
            reply([text("The plans are ready.")]),
        ]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;

        const turnId = await startTurn(threadId, "plan two things");
        expect((await turns.outcome(turnId))?.status).toBe("done");

        const { rows } = await rig.pool.query<{ thread_id: string; instance_key: string; active_turn_id: string | null }>(
            "SELECT thread_id, instance_key, active_turn_id FROM cortex_analysis_threads WHERE parent_thread_id = $1 ORDER BY instance_key",
            [threadId],
        );
        expect(rows).toEqual([
            { thread_id: instanceThreadIdOf(threadId, "planner", `${turnId}-p1`), instance_key: "1", active_turn_id: `${turnId}-p1` },
            { thread_id: instanceThreadIdOf(threadId, "planner", `${turnId}-p2`), instance_key: "2", active_turn_id: `${turnId}-p2` },
        ]);
        // The placeholder of each call names its agent, thus the chat can send to it before its report.
        const results = await toolResultsOf(threadId);
        expect(results).toContain("The call runs a turn of the agent planner-1.");
        expect(results).toContain("The call runs a turn of the agent planner-2.");

        releasePlanners();
        await DBOS.retrieveWorkflow(`${turnId}-p1`).getResult();
        await DBOS.retrieveWorkflow(`${turnId}-p2`).getResult();
    });

    it("gives the live turn of a planner, which has no record yet, to a read with no cursor and to a read from the start of the thread", async () => {
        await seedAnalysis();
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => (release = resolve));
        let asked = false;
        plannerProvider = scriptedModel([
            async () => {
                asked = true;
                await released;
                return callTools(
                    toolCall("s1", "submit", { plan: candidate, runner_brief: { goal: "Compare the groups.", matters: [], limits: [], latitude: "fixed" } }),
                );
            },
        ]).provider;
        provider = scriptedModel([callTools(toolCall("p1", "start_agent", planStart("Which genes differ?"))), reply([text("Planned.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "plan it");
        await waitUntil(() => asked);
        const plannerTurn = `${turnId}-p1`;
        const plannerThread = instanceThreadIdOf(threadId, "planner", plannerTurn);
        const start: ThreadCursor = { turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 };
        const readers = [threadReader(plannerThread), threadReader(plannerThread, start)];
        try {
            expect(await turnRecords(plannerThread)).toEqual([]);
            for (const reader of readers) {
                await waitUntil(() => reader.events().some((event) => event.type === "turn-started"), 2_000);
                expect(reader.events().find((event) => event.type === "turn-started")).toMatchObject({ turnId: plannerTurn });
                expect(reader.events().some(endedOf(plannerTurn))).toBe(false);
            }

            release();
            for (const reader of readers) await waitUntil(() => reader.events().some(endedOf(plannerTurn)));
        } finally {
            release();
            for (const reader of readers) await reader.stop();
            await turns.outcome(turnId);
        }
    });

    it("continues the turn of a planner from a cursor inside it when the turn has no record and no claim", async () => {
        await seedAnalysis();
        plannerProvider = scriptedModel([
            callTools(toolCall("s1", "submit", { plan: candidate, runner_brief: { goal: "Compare the groups.", matters: [], limits: [], latitude: "fixed" } })),
        ]).provider;
        provider = scriptedModel([callTools(toolCall("p1", "start_agent", planStart("Which genes differ?"))), reply([text("Planned.")])]).provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const turnId = await startTurn(threadId, "plan it");
        await turns.outcome(turnId);
        const plannerTurn = `${turnId}-p1`;
        await DBOS.retrieveWorkflow(plannerTurn).getResult();
        const plannerThread = instanceThreadIdOf(threadId, "planner", plannerTurn);
        const start: ThreadCursor = { turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 };
        const reader = threadReader(plannerThread, start);
        try {
            await waitUntil(() => reader.events().some(endedOf(plannerTurn)));
        } finally {
            await reader.stop();
        }
        // A planner turn that ends before its run stores no record, and its end releases the thread.
        await rig.pool.query("DELETE FROM cortex_thread_turns WHERE thread_id = $1", [plannerThread]);
        await rig.pool.query("UPDATE cortex_analysis_threads SET active_turn_id = NULL WHERE thread_id = $1", [plannerThread]);

        const turnEvents = reader.events().filter((event) => event.type === "frame" || event.type === "turn-ended");
        expect(turnEvents.length).toBeGreaterThan(3);
        const again = threadReader(plannerThread, turnEvents[1]?.cursor);
        try {
            await waitUntil(() => again.events().some(endedOf(plannerTurn)));
            const later = again.events().filter((event) => event.type !== "item");
            const bodyOf = (event: ThreadEvent): unknown => (event.type === "frame" ? event.frame : event.type);
            expect(later.map(bodyOf)).toEqual(turnEvents.slice(2).map(bodyOf));
        } finally {
            await again.stop();
        }
    });

    it("validates typed references at open, enforces resend idempotency on references, and streams/replays them", async () => {
        await seedAnalysis();
        const scripted = scriptedModel([reply([text("Analyzed.")])]);
        provider = scripted.provider;
        const threadId = `thread-${rig.nextWorkflowId()}`;
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "project-1", threadId } });

        // Invalid references refused before any thread row exists.
        const bad = await turns.open(session, {
            analysisId: ANALYSIS,
            threadId,
            messageId: `msg-bad-${rig.nextWorkflowId()}`,
            userInput: "Check this",
            references: [{ kind: "file", path: "/a1/de.csv", selection: { rows: [{ from: 10, to: 5 }] } }],
        });
        expect(bad.kind).toBe("invalid_references");
        expect((await createThreadStore(rig.pool).getThread(threadId))._unsafeUnwrap()).toBeNull();

        // Valid references start the turn; identical resend is idempotent; mismatched references return message_id_in_use.
        const messageId = `msg-refs-${rig.nextWorkflowId()}`;
        const refA = [{ kind: "file" as const, path: "/analysis-wf/de.csv", selection: { columns: ["padj"] } }];
        const refB = [{ kind: "file" as const, path: "/analysis-wf/other.csv" }];

        const first = await turns.open(session, { analysisId: ANALYSIS, threadId, messageId, userInput: "Check padj", references: refA });
        expect(first.kind).toBe("started");
        if (first.kind !== "started") throw new Error("expected started");

        const movedOn = ViewTurnReferenceSchema.parse({ kind: "view", version: 1, screen: { theme: "dark", width: 900, height: 600 } });
        const sameResend = await turns.open(session, { analysisId: ANALYSIS, threadId, messageId, userInput: "Check padj", references: [...refA, movedOn] });
        expect(sameResend.kind).toBe("started");
        if (sameResend.kind === "started") expect(sameResend.turnId).toBe(first.turnId);

        const diffResend = await turns.open(session, { analysisId: ANALYSIS, threadId, messageId, userInput: "Check padj", references: refB });
        expect(diffResend).toEqual({ kind: "message_id_in_use" });

        const frames: ChatFrame[] = [];
        for await (const frame of turns.read(first.turnId)) frames.push(frame);
        const end = await turns.outcome(first.turnId);
        expect(end?.status).toBe("done");

        const userStart = frames.find((f) => f.type === "message-start" && f.role === "user");
        expect(userStart).toBeDefined();
        if (userStart === undefined) throw new Error("expected user message-start");
        expect(userStart.references).toEqual(refA);

        const page = (await createThreadHistory(rig.pool).loadPage(threadId, { limit: 20 }))._unsafeUnwrap();
        const replayed = await storedMessagesToChat(page.turns.flat());
        expect(replayed.find((m) => m.role === "user")?.references).toEqual(refA);
    });
});
