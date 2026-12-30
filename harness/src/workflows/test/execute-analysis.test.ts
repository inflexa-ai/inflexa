/**
 * Body-level tests for `executeAnalysis` parent workflow.
 *
 * These tests drive `runExecuteAnalysisBody` (the workflow body) with a
 * fake DBOS surface and a fake deps bundle. They cover the parts of the
 * design contract that don't require a real DBOS engine or a Postgres
 * testcontainer:
 *
 *   10.7  Failure isolation — B fails; A/C continue and complete; nothing
 *         is cancelled; the run lands partial (charge=ok). Only B's
 *         transitive dependents are doomed (marked skipped, never
 *         dispatched).
 *   10.8  External cancel — operator cancels child mid-flight; cascade
 *         reaps siblings; charge=canceled, mandate=workflow-canceled.
 *   10.10 Stream emission — every UI part flows through `emitStreamPart`;
 *         `cortex_runs.parts` is never touched (the fake pool would surface
 *         a write).
 *   10.11 Terminal billing close — charge closed on success, failure, and
 *         external-cancel paths (one assertion per).
 *   10.14 collectAndComplete writes nothing to a conversation thread (no
 *         dep calls thread-writing helpers — the test asserts on the
 *         deps surface).
 *   Pause — a refused charge with the suspend flag waits in the body of
 *         the run. The fake `DBOS.recv` gives the resume message at once.
 *   The run agent — the end of the steps waits for the outcome of the run
 *         agent. The fake `DBOS.recv` gives the outcome that the test names.
 *
 * The deeper end-to-end paths (10.6 chaos recovery, the pause of a step and its
 * resume, 10.12 synthesis) need a real DBOS context and live outside this file.
 */

import { dbosRecvRecorder, dbosWriteStreamRecorder } from "./__fixtures__/dbos-event-mocks.js";
import { RUN_AGENT_OUTCOME_TOPIC, type RunAgentOutcome } from "../../agents/run-agent-turn.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type { MemoryPort } from "../../memory/port.js";
import { collapseWhitespace } from "../../lib/text.js";
import { errorOf } from "../../lib/thrown.js";
import {
    ANALYSIS_STATE_WRITE,
    ON_CONFLICT_DO_NOTHING,
    ON_CONFLICT_DO_UPDATE,
    OPEN_STEPS_END,
    PAUSE_CLEAR_WRITE,
    PAUSE_RECORD_WRITE,
    RUN_STATUS_WRITE_PARAM,
    RUNS_PARTS_WRITE,
    RUNS_STATUS_WRITE,
    RUNS_STATUS_WRITE_ANY_CASE,
    STEP_SEED_INSERT,
    STEP_STATUS_WRITE_PARAM,
    SYNTHESIS_STATUS_WRITE,
} from "./sql-writes.js";
import { z } from "zod";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Error as DBOSErrors, type StepConfig } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync } from "neverthrow";
import { ChatPartSchema, DagStatePartSchema, RunSynthesisPartSchema } from "@inflexa-ai/harness/contracts/schemas/chat-parts.js";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { Pool } from "pg";
import { createPostgresMemory } from "../../memory/postgres-memory.js";
import type { AgentSession } from "../../auth/types.js";
import type { RunChargeOutcome } from "../../billing/run-charge.js";

import { runExecuteAnalysisBody, SYNTHESIS_FAILED_NOTE, synthesisRowUpdate } from "../execute-analysis.js";
import type { ExecuteAnalysisDeps, ExecuteAnalysisInput, RunObservation } from "../execute-analysis.js";
import type { ActSession, RunProvenanceEvent, SessionProvenanceEvent } from "../../provenance/seam.js";
import type { SandboxStepInput, SandboxStepResult } from "../sandbox-step.js";
import { RESUME_MESSAGE } from "../pause.js";
import { persistSynthesis } from "../../execution/run-synthesis.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import type { AnalysisStep } from "../../schemas/workflow-state.js";
import type { SynthesisDraft } from "../../schemas/run-synthesis.js";
import type { KnowledgeClient } from "../../tools/knowledge/client.js";
import { contractAnswer, fakeKnowledgeClient } from "../../tools/knowledge/__fixtures__/fake-client.js";
import { type CapturingLogger, createCapturingLogger } from "../../__tests__/setup/logger.js";
import { RUN_END_EVENT_KEY } from "../../execution/run-end-record.js";
import { captureMetrics } from "../../__tests__/setup/metrics.js";
import { presentAt, presentFind, presentGet } from "../../lib/present.js";
import { singleCatalog } from "../../catalog/owner.js";
import { testRunSetup, createInMemoryCatalog } from "../../catalog/memory.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { isRetryableRunStatus } from "../../tools/execute-analysis.js";
import { memoryHost, readAccessOver, refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import type { HostFiles } from "../../workspace/host-files.js";
import { createReadAccess } from "../../workspace/read-access.js";

// ── Fake DBOS surface ────────────────────────────────────────────────

type FakeWorkflowHandle = {
    readonly workflowID: string;
    getResult(): Promise<SandboxStepResult>;
};

/**
 * Fake checkpointed clock. `DBOS.now()` returns the current value then advances
 * by a fixed step, so every emitted `atMs` is a distinct, deterministic value
 * that is unmistakably stub-sourced — the base is ~Jan 1970, far below any real
 * `Date.now()`. Resetting `nowMs` back to the base and re-running the body
 * reproduces the identical timestamp sequence, modelling how the real
 * checkpointed `DBOS.now()` re-reads the same recorded values on replay.
 */
const FAKE_CLOCK_BASE_MS = 1_000_000;
const FAKE_CLOCK_STEP_MS = 1_000;

type FakeDbosState = {
    cancelled: Set<string>;
    pendingHandles: Map<string, FakeWorkflowHandle>;
    /** Per-step child results the `DBOS.startWorkflow` mock hands back. */
    childResults: Map<string, SandboxStepResult | Error>;
    /** Every child input the parent dispatched — the seed the child actually received. */
    childInputs: SandboxStepInput[];
    /** Parts captured from `DBOS.writeStream("events", …)`. */
    emittedParts: Array<Record<string, unknown>>;
    /** Step-name → message: makes the matching `DBOS.runStep` throw. */
    throwOnStep: Map<string, string>;
    /**
     * Step-name → error INSTANCE thrown as-is — for paths that branch on the
     * error's class (the cancellation guard), where `throwOnStep`'s plain
     * `new Error(message)` cannot reach the branch.
     */
    throwErrorOnStep: Map<string, Error>;
    /** Step-name → value the matching `DBOS.runStep` returns instead of running its body. */
    resultOnStep: Map<string, unknown>;
    /** Monotonic fake clock (ms); `DBOS.now()` reads it then advances by `FAKE_CLOCK_STEP_MS`. */
    nowMs: number;
    workflowIdCounter: number;
    /** The topic of each `DBOS.recv`, in call order. Each one is a wait of a pause, and the fake gives the resume message. */
    recvTopics: string[];
    /** Runs at each `DBOS.recv`, before the fake gives the resume message: a test reads the state of the wait. */
    onRecv: (() => void) | undefined;
    /** The count of `DBOS.randomUUID` calls; the fake gives `uuid-<count>`. */
    uuidCounter: number;
    /** Step-name → attempt number: a cancel lands before that attempt, and the fake throws the engine cancel instead of running it. */
    cancelBeforeAttempt: Map<string, number>;
    /** What `DBOS.stepStatus` gives while an attempt of a step runs. */
    stepStatus: { stepID: number; currentAttempt: number; maxAttempts: number } | undefined;
    /** Every `DBOS.setEvent` call in order. */
    events: Array<{ key: string; value: unknown }>;
    /** Makes `DBOS.setEvent` throw this error. */
    setEventError: Error | null;
    /** Order of the acts that a test marks, with the `setEvent` calls: a test pushes its own marks. */
    timeline: string[];
    /** The outcome that the run agent sends after the end of the steps. */
    runAgentOutcome: RunAgentOutcome;
    /** What `DBOS.patch` answers: true for a run that takes the patch, false for a run that replays from before it. */
    patched: boolean;
    /** What `DBOS.patch` answers for the patch of the run agent. */
    runAgentPatched: boolean;
    /** Each operation that the body consumed, in order: the step names, the clock reads, the stream writes, the child starts, and the waits. A patch call is not an operation, a replay answers it from the record. */
    ops: string[];
    /** The config of each step, by the name of the step. */
    stepConfigs: Map<string, StepConfig>;
};

let dbosState: FakeDbosState;

type RunAgentScript =
    | { readonly kind: "produced"; readonly aboutLine?: string }
    | { readonly kind: "blocker"; readonly reason: string }
    | { readonly kind: "no-summaries" }
    | { readonly kind: "failed"; readonly reason: string; readonly beforeStepsEnded?: boolean };

/**
 * End the run with one outcome of the run agent. The end of the steps is stubbed with whether a step submitted a
 * summary and whether the run agent failed before it, and the fake `DBOS.recv` gives the outcome that the run agent sends.
 */
function scriptRunAgent(script: RunAgentScript): void {
    dbosState.resultOnStep.set("run-agent.steps-ended", {
        summaries: script.kind !== "no-summaries",
        runAgentFailed: script.kind === "failed" && script.beforeStepsEnded === true,
    });
    dbosState.runAgentOutcome =
        script.kind === "produced"
            ? {
                  status: "produced",
                  findings: [{ title: "FOXP3 marks the response", confidence: "high" }],
                  text: "The synthesis is ready.",
                  synthesisPath: "runs/run-test/synthesis.json",
                  aboutLine: script.aboutLine ?? "Interferon response of treated fibroblasts",
              }
            : script.kind === "failed"
              ? { status: "failed", reason: script.reason, findings: [], text: "" }
              : { status: "reported", reason: script.kind === "blocker" ? script.reason : "No step submitted a summary.", findings: [], text: "No synthesis." };
}

/**
 * Run the body as the body of a workflow, thus a cause of a pause waits in place. Each step still runs inline, and
 * the fake `DBOS.recv` ends each wait with the resume message.
 */
async function runInWorkflow(): Promise<void> {
    const dbos = await import("@dbos-inc/dbos-sdk");
    Reflect.set(
        dbos.DBOS,
        "isInWorkflow",
        mock(() => true),
    );
}

/** A dag-state part as the body emits it; the parse fails the test on a drifted shape. */
const DagStateSchema = z.looseObject({
    type: z.literal("data-dag-state"),
    steps: z.array(z.looseObject({ id: z.string(), status: z.string() })),
});

/** The terminal run part (completed or failed) as the body emits it. */
const RunTerminalSchema = z.looseObject({
    type: z.enum(["data-run-failed", "data-run-completed"]),
    status: z.string().optional(),
    error: z.string().optional(),
});

/** The dag-state parts of a captured stream, in write order; a malformed part fails the test. */
function dagStatesOf(parts: ReadonlyArray<Record<string, unknown>>) {
    return parts.map((p) => DagStateSchema.parse(p));
}

/** The one terminal run part of a captured stream, or `undefined` when the run wrote none. */
function terminalOf(parts: ReadonlyArray<Record<string, unknown>>) {
    const found = parts.find((p) => p.type === "data-run-failed" || p.type === "data-run-completed");
    return found === undefined ? undefined : RunTerminalSchema.parse(found);
}

/**
 * The mocks below are installed by DIRECT property assignment on the DBOS
 * class, which `mock.restore()` does NOT undo — without an explicit restore
 * the fakes would leak into every later test file in the same bun process
 * (e.g. the DBOS testcontainer smoke tests). Capture the originals once,
 * put them back in `afterAll`.
 */
let originalDbosFns: Record<string, unknown> | undefined;
let originalStepStatus: PropertyDescriptor | undefined;
let originalWorkflowId: PropertyDescriptor | undefined;

async function mockDbos(): Promise<void> {
    const dbos = await import("@dbos-inc/dbos-sdk");

    originalDbosFns ??= {
        runStep: dbos.DBOS.runStep.bind(dbos.DBOS),
        startWorkflow: dbos.DBOS.startWorkflow.bind(dbos.DBOS),
        writeStream: dbos.DBOS.writeStream.bind(dbos.DBOS),
        cancelWorkflow: dbos.DBOS.cancelWorkflow.bind(dbos.DBOS),
        waitFirst: dbos.DBOS.waitFirst.bind(dbos.DBOS),
        recv: dbos.DBOS.recv.bind(dbos.DBOS),
        now: dbos.DBOS.now.bind(dbos.DBOS),
        setEvent: dbos.DBOS.setEvent.bind(dbos.DBOS),
        randomUUID: dbos.DBOS.randomUUID.bind(dbos.DBOS),
        isInWorkflow: dbos.DBOS.isInWorkflow.bind(dbos.DBOS),
        patch: dbos.DBOS.patch.bind(dbos.DBOS),
    };
    originalStepStatus ??= Object.getOwnPropertyDescriptor(dbos.DBOS, "stepStatus");
    originalWorkflowId ??= Object.getOwnPropertyDescriptor(dbos.DBOS, "workflowID");

    // `DBOS.runStep` — execute the wrapped fn immediately, unless the step name
    // is registered to throw (the synthesis-failure path injects a throw at the
    // first read of the synthesis, "synthesis.read-summaries"). A step with
    // `retriesAllowed` runs up to `maxAttempts` times with no wait, and `DBOS.stepStatus`
    // gives the attempt, as DBOS does. A cancel is never retried, and the last attempt
    // throws its own error.
    Reflect.set(
        dbos.DBOS,
        "runStep",
        mock(async (fn: () => Promise<unknown>, config?: StepConfig) => {
            dbosState.ops.push(`step:${config?.name ?? "(unnamed)"}`);
            if (config?.name !== undefined) dbosState.stepConfigs.set(config.name, config);
            const injectedError = config?.name ? dbosState.throwErrorOnStep.get(config.name) : undefined;
            if (injectedError !== undefined) throw injectedError;
            const injected = config?.name ? dbosState.throwOnStep.get(config.name) : undefined;
            if (injected !== undefined) throw new Error(injected);
            // A stubbed result stands in for a named step's body, so a test can drive
            // the value the parent workflow persists (e.g. the synthesis outcome)
            // without standing up that step's real machinery (provider, on-disk
            // summaries, embedder). `.has` is the gate so a falsy stub still applies.
            if (config?.name && dbosState.resultOnStep.has(config.name)) {
                return dbosState.resultOnStep.get(config.name);
            }
            // The thread of each step instance under the run agent, which the fake pool does not hold.
            if (config?.name?.startsWith("run-agent.step-instance:") === true) return `step-thread-${config.name.slice("run-agent.step-instance:".length)}`;
            const maxAttempts = config?.retriesAllowed ? (config.maxAttempts ?? 3) : 1;
            const cancelAt = config?.name ? dbosState.cancelBeforeAttempt.get(config.name) : undefined;
            for (let attempt = 1; ; attempt++) {
                if (attempt === cancelAt) throw new DBOSErrors.DBOSWorkflowCancelledError("run-test");
                dbosState.stepStatus = { stepID: 0, currentAttempt: attempt, maxAttempts };
                try {
                    return await fn();
                } catch (error) {
                    if (error instanceof DBOSErrors.DBOSWorkflowCancelledError || attempt >= maxAttempts) throw error;
                    if (config?.shouldRetry !== undefined && !(await config.shouldRetry(error))) throw error;
                } finally {
                    dbosState.stepStatus = undefined;
                }
            }
        }),
    );

    Object.defineProperty(dbos.DBOS, "stepStatus", { configurable: true, get: () => dbosState.stepStatus });
    // The row of a pause names the workflow that waits.
    Object.defineProperty(dbos.DBOS, "workflowID", { configurable: true, get: () => "run-test" });

    // The body runs outside a workflow, thus no cause pauses it. A pause test calls `runInWorkflow`.
    Reflect.set(
        dbos.DBOS,
        "isInWorkflow",
        mock(() => false),
    );

    Reflect.set(
        dbos.DBOS,
        "randomUUID",
        mock(() => {
            dbosState.uuidCounter += 1;
            return Promise.resolve(`uuid-${dbosState.uuidCounter}`);
        }),
    );

    // `DBOS.setEvent` — record the key and the value, or throw the configured error.
    Reflect.set(
        dbos.DBOS,
        "setEvent",
        mock((key: string, value: unknown) => {
            if (dbosState.setEventError !== null) return Promise.reject(dbosState.setEventError);
            dbosState.events.push({ key, value });
            dbosState.timeline.push(`setEvent ${key}`);
            return Promise.resolve();
        }),
    );

    // `DBOS.startWorkflow(callable, { workflowID })(input)` — return a fake
    // handle resolving to the configured child result for the step.
    Reflect.set(
        dbos.DBOS,
        "startWorkflow",
        mock((_callable: unknown, opts: { workflowID: string }) => (input: SandboxStepInput) => {
            dbosState.ops.push(`start:${input.stepId}`);
            dbosState.childInputs.push(input);
            const result = dbosState.childResults.get(input.stepId);
            if (!result) {
                return Promise.reject(new Error(`no fake result for step ${input.stepId}`));
            }
            const handle = handleFor(opts.workflowID, result);
            dbosState.pendingHandles.set(opts.workflowID, handle);
            return Promise.resolve(handle);
        }),
    );

    await dbosWriteStreamRecorder(dbosState.emittedParts);
    const recordWrites = dbos.DBOS.writeStream.bind(dbos.DBOS);
    Reflect.set(
        dbos.DBOS,
        "writeStream",
        mock((name: string, part: unknown) => {
            const type = parseUnknownRecord(part)?.type;
            dbosState.ops.push(`write:${typeof type === "string" ? type : "(untyped)"}`);
            return recordWrites(name, part);
        }),
    );

    Reflect.set(
        dbos.DBOS,
        "patch",
        mock((name: string) => Promise.resolve(name === "run-agent" ? dbosState.runAgentPatched : dbosState.patched)),
    );

    // `DBOS.cancelWorkflow` — record + resolve.
    Reflect.set(
        dbos.DBOS,
        "cancelWorkflow",
        mock((workflowID: string) => {
            dbosState.cancelled.add(workflowID);
            return Promise.resolve(undefined);
        }),
    );

    // `DBOS.waitFirst` — the fake handles all settle immediately, so "first to
    // finish" is the first in-flight handle. Returning it deterministically
    // mirrors the checkpointed winner the real `waitFirst` records.
    Reflect.set(
        dbos.DBOS,
        "waitFirst",
        mock((handles: FakeWorkflowHandle[]) => {
            dbosState.ops.push("waitFirst");
            if (handles.length === 0) return Promise.reject(new Error("waitFirst: empty handles"));
            return Promise.resolve(handles[0]);
        }),
    );

    await dbosRecvRecorder(dbosState, RESUME_MESSAGE, (topic) => (topic === RUN_AGENT_OUTCOME_TOPIC ? dbosState.runAgentOutcome : undefined));

    // `DBOS.now()` — a checkpointed clock in the real engine; here a deterministic
    // monotonic fake so every emitted provenance `atMs`/`durationMs` is
    // stub-sourced (never `Date.now()`) and reproducible across a re-run.
    Reflect.set(
        dbos.DBOS,
        "now",
        mock(() => {
            dbosState.ops.push("now");
            const t = dbosState.nowMs;
            dbosState.nowMs += FAKE_CLOCK_STEP_MS;
            return Promise.resolve(t);
        }),
    );
}

afterEach(() => {
    mock.restore();
});

afterAll(async () => {
    if (!originalDbosFns) return;
    const dbos = await import("@dbos-inc/dbos-sdk");
    for (const [name, fn] of Object.entries(originalDbosFns)) {
        Reflect.set(dbos.DBOS, name, fn);
    }
    if (originalStepStatus) Object.defineProperty(dbos.DBOS, "stepStatus", originalStepStatus);
    if (originalWorkflowId) Object.defineProperty(dbos.DBOS, "workflowID", originalWorkflowId);
});

beforeEach(async () => {
    dbosState = {
        cancelled: new Set(),
        pendingHandles: new Map(),
        childResults: new Map(),
        childInputs: [],
        emittedParts: [],
        throwOnStep: new Map(),
        throwErrorOnStep: new Map(),
        resultOnStep: new Map(),
        nowMs: FAKE_CLOCK_BASE_MS,
        workflowIdCounter: 0,
        recvTopics: [],
        onRecv: undefined,
        uuidCounter: 0,
        cancelBeforeAttempt: new Map(),
        stepStatus: undefined,
        events: [],
        setEventError: null,
        timeline: [],
        runAgentOutcome: { status: "reported", reason: "The run has no synthesis.", findings: [], text: "No synthesis." },
        patched: true,
        runAgentPatched: true,
        ops: [],
        stepConfigs: new Map(),
    };
    // The run agent of the run, and the end of its steps with a summary, which the fake pool does not hold.
    dbosState.resultOnStep.set("run-agent.thread", "run-thread-test");
    dbosState.resultOnStep.set("run-agent.steps-ended", { summaries: true, runAgentFailed: false });
    dbosState.resultOnStep.set("run-agent.read-synthesis", null);
    await mockDbos();
});

// ── Fake pool ────────────────────────────────────────────────────────

type FakePool = {
    readonly queries: Array<{ text: string; values?: readonly unknown[] }>;
    /** A real `Pool` whose `query` and `connect` the fake overrides; the own properties win at runtime. */
    readonly pool: Pool;
};

/** The status write of `persist-final-status`. The fake pool answers an unmatched query with no changed row, so a test of the won path answers this prefix with one row. */
const RUN_STATUS_WRITE = "UPDATE cortex_runs SET status = $1";
const WON_STATUS_WRITE = { [RUN_STATUS_WRITE]: [{}] };
/** An answer of the server that no later try of the same write changes. */
const REFUSED = Object.assign(new Error("permission denied"), { code: "42501", severity: "ERROR" });

/** The answer to one matching query: rows, or an `Error` that makes the query throw. */
type FakeAnswer = unknown[] | Error;

/**
 * A configured `Error` makes the matching query throw, the way a failed driver call does. A function
 * answers by the zero-based count of the earlier queries with the same prefix, so a test can fail the first
 * attempt of a write and let the next attempt change the row.
 */
function makeFakePool(rowByText: Record<string, FakeAnswer | ((call: number) => FakeAnswer)> = {}): FakePool {
    const queries: FakePool["queries"] = [];
    const callsByPrefix = new Map<string, number>();
    const answer = (q: { text: string; values?: readonly unknown[] }) => {
        queries.push(q);
        // Crude prefix match on the whitespace-normalized text — returns the configured
        // rows for the first prefix that hits, otherwise an empty rowset.
        const text = collapseWhitespace(q.text);
        for (const prefix of Object.keys(rowByText)) {
            if (text.startsWith(prefix)) {
                const call = callsByPrefix.get(prefix) ?? 0;
                callsByPrefix.set(prefix, call + 1);
                const configured = presentGet(rowByText, prefix);
                const rows = typeof configured === "function" ? configured(call) : configured;
                if (Array.isArray(rows)) return Promise.resolve({ rows, rowCount: rows.length });
                return Promise.reject(rows);
            }
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
    };
    const query = async (q: string | { text: string; values?: readonly unknown[] }, values?: unknown[]) =>
        answer(typeof q === "string" ? { text: q, values: values ?? [] } : q);
    // A transaction client answers from the same map and records into the same timeline as the pool.
    const connect = () =>
        Promise.resolve({
            query,
            release: () => undefined,
        });
    return { queries, pool: Object.assign(new Pool(), { query, connect }) };
}

/** Each write of the analysis row. A run never marks its analysis. */
function analysisWrites(pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> {
    return pool.queries.filter((q) => ANALYSIS_STATE_WRITE.test(q.text));
}

/** The writes of the row of a pause and of its delete. */
function pauseWrites(pool: FakePool): {
    readonly recorded: Array<{ text: string; values?: readonly unknown[] }>;
    readonly cleared: Array<{ text: string; values?: readonly unknown[] }>;
} {
    return {
        recorded: pool.queries.filter((q) => PAUSE_RECORD_WRITE.test(q.text)),
        cleared: pool.queries.filter((q) => PAUSE_CLEAR_WRITE.test(q.text)),
    };
}

// ── Fake handle factory ──────────────────────────────────────────────

function isStepResult(value: SandboxStepResult | Error): value is SandboxStepResult {
    return errorOf(value) === undefined;
}

function handleFor(workflowID: string, result: SandboxStepResult | Error): FakeWorkflowHandle {
    return {
        workflowID,
        getResult(): Promise<SandboxStepResult> {
            if (!isStepResult(result)) return Promise.reject(result);
            return Promise.resolve(result);
        },
    };
}

// ── Deps factory ─────────────────────────────────────────────────────

type FakeDepsRecord = {
    /** Reference to `dbosState.emittedParts` — the parts written via writeStream. */
    readonly emittedParts: Array<Record<string, unknown>>;
    readonly chargeCloseCalls: Array<{ outcome: RunChargeOutcome }>;
    readonly mandateRevokeCalls: Array<{ reason: string }>;
    readonly threadWrites: Array<{ kind: string }>;
};

/** One complete child per name: the smallest happy-path child result set of a step DAG. */
function completeResults(...names: string[]): Map<string, SandboxStepResult | Error> {
    return new Map(names.map((name) => [name, { status: "complete", durationMs: 1, finishReason: "stop", error: null }]));
}

function makeDeps(opts: {
    childResults: Map<string, SandboxStepResult | Error>;
    pool: FakePool;
    emitRunEvent?: (event: RunProvenanceEvent, session: AgentSession) => void;
    observeRun?: (observation: RunObservation) => void;
    knowledge?: KnowledgeClient;
}): {
    deps: ExecuteAnalysisDeps;
    record: FakeDepsRecord;
} {
    dbosState.childResults = opts.childResults;

    const record: FakeDepsRecord = {
        emittedParts: dbosState.emittedParts,
        chargeCloseCalls: [],
        mandateRevokeCalls: [],
        threadWrites: [],
    };

    const deps: ExecuteAnalysisDeps = {
        catalogs: singleCatalog(createInMemoryCatalog()),
        pool: opts.pool.pool,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: () => {
            return Promise.reject(new Error("sandboxStepCallable should not be invoked directly"));
        },
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/tmp/cortex-execute-analysis-test", id)),
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        readAccess: refusingReadAccess,
        memory: createPostgresMemory({
            pool: {
                query: () => Promise.resolve({ rows: [], rowCount: 0 }),
                connect: () => {
                    return Promise.reject(new Error("memory: no transaction in the execute-analysis tests"));
                },
            },
        }),
        synthesisModel: "test-synthesis-model",
        runCharge: {
            open: () => okAsync(undefined),
            close: ({ outcome }) => {
                record.chargeCloseCalls.push({ outcome });
                return okAsync(undefined);
            },
        },
        runAuthorizer: {
            authorize() {
                throw new Error("runAuthorizer.authorize not exercised in body tests");
            },
            revoke(_runSession, reason) {
                record.mandateRevokeCalls.push({ reason });
                return okAsync(undefined);
            },
            revokeByMandateId() {
                throw new Error("runAuthorizer.revokeByMandateId not exercised in body tests");
            },
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        },
        observeRun: opts.observeRun,
        templateSource: opts.knowledge,
    };
    return {
        // The spread copy carries the emit dep only when the caller gave one, so the
        // "no run emit" tests exercise a genuinely absent member.
        deps: opts.emitRunEvent ? { ...deps, provenance: { emitRunEvent: opts.emitRunEvent } } : deps,
        record,
    };
}

// ── Test inputs ──────────────────────────────────────────────────────

/** The plan data one step carries into the workflow input — the seed is composed FROM this. */
function planStep(id: string, dependsOn: readonly string[]): AnalysisStep {
    return {
        id,
        name: `step ${id}`,
        track: "T1",
        step_type: "analysis",
        question: `question ${id}`,
        acceptance_criteria: [`criterion ${id}`],
        depends_on: [...dependsOn],
        status: "pending",
        agent: "agent-x",
        maxSteps: 10,
    };
}

/** The agent of each step of `input`, as the setup of the run names it in a step event. */
const STEP_AGENT = { agentId: "agent-x", name: "Analyst", promptHash: "sha256:test" };

function input(steps: Array<{ id: string; depends_on?: readonly string[] }>, synthesisEnabled?: boolean): ExecuteAnalysisInput {
    const ids = steps.map((s) => s.id);
    return {
        setup: testRunSetup(["agent-x"]),
        analysisId: "a1",
        planId: "p1",
        planSummary: "test plan",
        threadId: null,
        steps: steps.map((s) => ({ id: s.id, depends_on: s.depends_on ?? [] })),
        planStepById: Object.fromEntries(steps.map((s) => [s.id, planStep(s.id, s.depends_on ?? [])])),
        agentByStepId: Object.fromEntries(ids.map((id) => [id, "agent-x"])),
        synthesisEnabled,
        runSession: {
            identity: { user: "u-1", org: "org-1" },
            scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
            provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
            runFrame: { runId: "run-test" },
            auth: makeLocalAuth(),
        },
    };
}

// ── Retry from step ──────────────────────────────────────────────────

describe("executeAnalysis retry from step", () => {
    const chain = [{ id: "A" }, { id: "B", depends_on: ["A"] }, { id: "C", depends_on: ["B"] }];
    const retryInput = (): ExecuteAnalysisInput => ({ ...input(chain, false), reusedStepRunById: { A: "run-src" } });

    it("dispatches only the steps that the source run did not complete, and ends completed", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const events: RunProvenanceEvent[] = [];
        const { deps } = makeDeps({ pool, emitRunEvent: (e) => events.push(e), childResults: completeResults("B", "C") });

        const result = await runExecuteAnalysisBody(retryInput(), deps);

        expect(dbosState.childInputs.map((child) => child.stepId)).toEqual(["B", "C"]);
        expect(result.status).toBe("completed");
        expect([...result.completedSteps].sort()).toEqual(["A", "B", "C"]);
        // The source run emitted the end of A, thus this run emits none.
        expect(events.flatMap((e) => (e.type === "step_completed" ? [e.stepId] : []))).toEqual(["B", "C"]);
    });

    it("seeds the ledger row of a reused step as completed with the run that ran it", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const { deps } = makeDeps({ pool, childResults: completeResults("B", "C") });

        await runExecuteAnalysisBody(retryInput(), deps);

        const seeds = pool.queries.filter((q) => STEP_SEED_INSERT.test(q.text));
        expect(seeds.length).toBe(1);
        // The tuples are 6 wide (runId, stepId, analysisId, wave, agentId, reusedFromRunId), in plan order.
        expect(presentAt(seeds, 0).values?.slice(0, 18)).toEqual([
            "run-test",
            "A",
            "a1",
            0,
            "agent-x",
            "run-src",
            "run-test",
            "B",
            "a1",
            1,
            "agent-x",
            null,
            "run-test",
            "C",
            "a1",
            2,
            "agent-x",
            null,
        ]);
    });

    it("shows a reused step completed in the opening observation and in each DAG snapshot", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const observations: RunObservation[] = [];
        const { deps, record } = makeDeps({ pool, observeRun: (o) => observations.push(o), childResults: completeResults("B", "C") });

        await runExecuteAnalysisBody(retryInput(), deps);

        expect(presentAt(observations, 0).steps.map((s) => [s.id, s.status])).toEqual([
            ["A", "completed"],
            ["B", "pending"],
            ["C", "pending"],
        ]);
        const dagParts = dagStatesOf(record.emittedParts.filter((p) => p.type === "data-dag-state"));
        expect(dagParts.length).toBeGreaterThan(0);
        for (const part of dagParts) expect(presentFind(part.steps, (s) => s.id === "A").status).toBe("completed");
    });
});

// ── 10.7 Failure isolation ───────────────────────────────────────────

describe("executeAnalysis body", () => {
    it("10.7 failure isolation: B fails → A and C run to completion; status partial, charge=ok", async () => {
        const pool = makeFakePool();
        // A/B/C dispatch together; B fails on its own merits. Nothing depends
        // on B, so A and C keep running and complete — the parent cancels
        // nothing.
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }],
                ["C", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }]), deps);

        expect(result.status).toBe("partial");
        expect([...result.completedSteps].sort()).toEqual(["A", "C"]);
        expect(result.failedSteps).toEqual(["B"]);
        // No sibling was cancelled.
        expect(dbosState.cancelled.size).toBe(0);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        expect(analysisWrites(pool)).toEqual([]);
        const terminal = record.emittedParts.find((p) => p.type === "data-run-failed" || p.type === "data-run-completed");
        expect(terminal?.type).toBe("data-run-completed");
        expect(terminalOf(record.emittedParts)?.status).toBe("partial");
    });

    it("blocked isolation: B blocked → A and C still complete; only B's dependents are doomed", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                [
                    "B",
                    {
                        status: "blocked",
                        durationMs: 1,
                        finishReason: "end_turn",
                        error: "required input file missing",
                    },
                ],
                ["C", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                // D intentionally has no configured result: if it were ever
                // dispatched the startWorkflow mock would throw and fail the test.
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D", depends_on: ["B"] }]), deps);

        expect(result.status).toBe("partial");
        expect(result.failedSteps).toContain("B");
        expect([...result.completedSteps].sort()).toEqual(["A", "C"]);
        expect(dbosState.cancelled.size).toBe(0);
        expect(dbosState.childInputs.map((i) => i.stepId)).not.toContain("D");
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
    });

    it("names a canceled step and a blocked step in the stream and to the observer as the ledger does", async () => {
        const { deps, record } = makeDeps({
            pool: makeFakePool(),
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "blocked", durationMs: 1, finishReason: "end_turn", error: "required input file missing" }],
                ["C", { status: "canceled", durationMs: 1, finishReason: null, error: null }],
            ]),
        });
        const observed: RunObservation[] = [];

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D", depends_on: ["B"] }], false), {
            ...deps,
            observeRun: (observation) => observed.push(observation),
        });

        const ended = { A: "completed", B: "blocked", C: "canceled", D: "skipped" };
        const statusesOf = (steps: readonly { readonly id: string; readonly status: string }[]) => Object.fromEntries(steps.map((s) => [s.id, s.status]));
        const last = DagStatePartSchema.parse(record.emittedParts.filter((p) => p.type === "data-dag-state").at(-1));
        expect(statusesOf(last.steps)).toEqual(ended);
        expect(last.steps.map((s) => s.error)).toEqual([undefined, "required input file missing", "canceled", undefined]);
        expect(statusesOf(observed.at(-1)?.steps ?? [])).toEqual(ended);
    });

    it("failure isolation: a diamond plan continues its independent branch; doomed dependents show skipped", async () => {
        const pool = makeFakePool();
        const events: RunProvenanceEvent[] = [];
        // A → B → D and A → C → E. B fails while C is in flight: D is doomed
        // (never dispatched — no configured result, so the startWorkflow mock
        // would throw), C completes, then E dispatches and completes.
        const { deps, record } = makeDeps({
            pool,
            emitRunEvent: (e) => events.push(e),
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }],
                ["C", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["E", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(
            input([
                { id: "A" },
                { id: "B", depends_on: ["A"] },
                { id: "C", depends_on: ["A"] },
                { id: "D", depends_on: ["B"] },
                { id: "E", depends_on: ["C"] },
            ]),
            deps,
        );

        expect(result.status).toBe("partial");
        expect([...result.completedSteps].sort()).toEqual(["A", "C", "E"]);
        expect(result.failedSteps).toEqual(["B"]);
        expect(dbosState.cancelled.size).toBe(0);
        expect(dbosState.childInputs.map((i) => i.stepId)).not.toContain("D");

        // The failure settlement marks D skipped in the very same dag emission
        // that shows B failed, while C (independent, still in flight) runs on.
        const dagParts = dagStatesOf(record.emittedParts.filter((p) => p.type === "data-dag-state"));
        const afterFailure = presentFind(dagParts, (p) => p.steps.some((s) => s.id === "B" && s.status === "failed"));
        expect(presentFind(afterFailure.steps, (s) => s.id === "D").status).toBe("skipped");
        expect(presentFind(afterFailure.steps, (s) => s.id === "C").status).toBe("running");
        const last = presentAt(dagParts, dagParts.length - 1);
        expect(presentFind(last.steps, (s) => s.id === "D").status).toBe("skipped");

        // Stream-only doom-marking: D's ledger row is touched by the pending
        // seed and the end of the open steps, never mid-run.
        expect(pool.queries.filter((q) => OPEN_STEPS_END.test(q.text))).toHaveLength(1);

        // Surviving siblings settle with their own provenance; D emits nothing.
        const stepStatusById = new Map(events.flatMap((e) => (e.type === "step_completed" ? [[e.stepId, e.status] as const] : [])));
        expect(stepStatusById.get("C")).toBe("completed");
        expect(stepStatusById.get("E")).toBe("completed");
        expect(stepStatusById.has("D")).toBe(false);

        // Every emitted part — including dag-states carrying "skipped" — passes
        // the published wire schema the react-client parser runs.
        for (const part of record.emittedParts) {
            const parsed = ChatPartSchema.safeParse(part);
            expect(
                parsed.success,
                `emitted part ${JSON.stringify(part)} does not conform to ChatPartSchema: ` + (parsed.success ? "" : JSON.stringify(parsed.error.issues)),
            ).toBe(true);
        }
    });

    it("multiple independent failures: run lands partial with the FIRST failure as the run-level reason", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "failed", durationMs: 1, finishReason: null, error: "first boom" }],
                ["B", { status: "failed", durationMs: 1, finishReason: null, error: "second boom" }],
                ["C", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }]), deps);

        expect(result.status).toBe("partial");
        expect([...result.failedSteps].sort()).toEqual(["A", "B"]);
        expect(result.completedSteps).toEqual(["C"]);
        // Run-level failureReason is the first failure in settlement order; the
        // per-step detail lives on the step ledger and the dag snapshot.
        const statusWrite = pool.queries.find((q) => RUNS_STATUS_WRITE.test(q.text) && q.values?.[0] === "partial");
        expect(statusWrite?.values?.[2]).toBe("first boom");
    });

    // ── waitFirst: multi-child completion ──────────────────────────────

    it("waitFirst settles one child per iteration → all-complete sets, status completed", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["C", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }]), deps);

        expect(result.status).toBe("completed");
        expect([...result.completedSteps].sort()).toEqual(["A", "B", "C"]);
        expect(result.failedSteps).toEqual([]);
        expect(result.canceledSteps).toEqual([]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
    });

    it("dag snapshot: each step carries its plan name, not its id", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        const dagParts = dagStatesOf(record.emittedParts.filter((p) => p.type === "data-dag-state"));
        expect(dagParts.length).toBeGreaterThan(0);
        for (const part of dagParts) {
            const step = presentFind(part.steps, (s) => s.id === "A");
            // The fixture gives name and id different values on purpose: asserting merely
            // "non-empty" would have passed against the id this join replaces.
            expect(step.name).toBe("step A");
            expect(step.name).not.toBe(step.id);
            // Declared on the contract but never held by the parent — absent, not defaulted.
            expect(step.artifactCount).toBeUndefined();
            expect(step.summary).toBeUndefined();
        }
    });

    it("each dependency-ready step starts at once", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["C", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }]), deps);

        expect(result.status).toBe("completed");
        const dagParts = dagStatesOf(record.emittedParts.filter((p) => p.type === "data-dag-state"));
        // First snapshot after dispatch: all three running at once, and the synthesis entry still pending.
        const first = presentAt(dagParts, 0);
        expect(first.steps.map((s) => s.status)).toEqual(["running", "running", "running", "pending"]);
    });

    // ── 10.8 External cancel cascade ───────────────────────────────────

    it("10.8 external cancel: every child returns canceled (no failure) → status canceled, mandate workflow-canceled", async () => {
        const pool = makeFakePool();
        // Operator cancelled the parent — propagated cancel to every child.
        // No child failed; no child reported budget_exceeded.
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                [
                    "A",
                    {
                        status: "canceled",
                        durationMs: 1,
                        finishReason: null,
                        error: null,
                    },
                ],
                [
                    "B",
                    {
                        status: "canceled",
                        durationMs: 1,
                        finishReason: null,
                        error: null,
                    },
                ],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

        expect(result.status).toBe("canceled");
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "canceled" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-canceled" }]);
        expect(analysisWrites(pool)).toEqual([]);
    });

    // ── 10.10 Stream emission ──────────────────────────────────────────

    it("10.10 every UI part flows through emitStreamPart; cortex_runs.parts is never written", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        // Run-started + dag-state(running) + dag-state(complete) + run-completed.
        expect(record.emittedParts.length).toBeGreaterThanOrEqual(4);
        const types = record.emittedParts.map((p) => p.type);
        expect(types).toContain("data-run-started");
        expect(types).toContain("data-dag-state");
        expect(types).toContain("data-run-completed");

        // No UPDATE on cortex_runs.parts.
        const partsWrites = pool.queries.filter((q) => RUNS_PARTS_WRITE.test(q.text));
        expect(partsWrites).toEqual([]);
    });

    // ── Wire-contract conformance ──────────────────────────────────────
    //
    // Guards the run-event stream contract: every part executeAnalysis puts on
    // the stream MUST validate against the published `ChatPartSchema` from
    // @inflexa-ai/harness/contracts — the exact schema the react-client consumer's
    // parser runs, which silently drops any part that fails. This catches the whole class of
    // "emitter and wire schema drifted apart" defects (missing/renamed/mistyped
    // fields) without asserting on field layout, so additive schema changes that
    // keep the emitter conformant don't break it.

    it("conformance: every part from a completed run validates against the wire schema", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        for (const part of record.emittedParts) {
            const result = ChatPartSchema.safeParse(part);
            expect(
                result.success,
                `emitted part ${JSON.stringify(part)} does not conform to ChatPartSchema: ` + (result.success ? "" : JSON.stringify(result.error.issues)),
            ).toBe(true);
        }
        // The two regressions the sweep found, asserted by intent (not layout):
        const started = record.emittedParts.find((p) => p.type === "data-run-started");
        expect(typeof started?.planSummary).toBe("string");
        expect(typeof started?.stepCount).toBe("number");
        const completed = record.emittedParts.find((p) => p.type === "data-run-completed");
        expect(typeof completed?.completedSteps).toBe("number");
        expect(typeof completed?.totalSteps).toBe("number");
        expect(Array.isArray(completed?.findings)).toBe(true);
    });

    // ── Run-completed usage aggregate ──────────────────────────────────

    it("run-completed carries the sum of the steps' rollups", async () => {
        const pool = makeFakePool();
        // Each child's rollup rides on its durable result — the only source the
        // parent reads, and the one a recovered parent reads back unchanged.
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                [
                    "A",
                    {
                        status: "complete",
                        durationMs: 1,
                        finishReason: "stop",
                        error: null,
                        usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 80 },
                    },
                ],
                [
                    "B",
                    {
                        status: "complete",
                        durationMs: 1,
                        finishReason: "stop",
                        error: null,
                        usage: { inputTokens: 55, outputTokens: 5, reasoningTokens: 9 },
                    },
                ],
            ]),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

        const completed = record.emittedParts.find((p) => p.type === "data-run-completed");
        expect(completed?.usage).toEqual({
            inputTokens: 155,
            outputTokens: 25,
            cacheReadInputTokens: 80,
            reasoningTokens: 9,
        });
        expect(ChatPartSchema.safeParse(completed).success).toBe(true);
    });

    it("run-completed carries no usage when no step reported one", async () => {
        // Absent, never an all-zero figure: a run whose providers said nothing
        // must stay distinguishable from one that genuinely spent nothing.
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        const completed = record.emittedParts.find((p) => p.type === "data-run-completed");
        if (completed === undefined) throw new Error("the data-run-completed part is absent");
        expect("usage" in completed).toBe(false);
    });

    it("run-completed aggregates only what settled children reported — a child that threw contributes nothing", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null, usage: { inputTokens: 70 } }],
                ["B", new Error("child exploded before returning a result")],
            ]),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

        const completed = record.emittedParts.find((p) => p.type === "data-run-completed");
        expect(completed?.status).toBe("partial");
        expect(completed?.usage).toEqual({ inputTokens: 70 });
    });

    it("conformance: data-run-failed from a failed run carries a string error", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }]]),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        const failed = record.emittedParts.find((p) => p.type === "data-run-failed");
        expect(failed).toBeDefined();
        expect(ChatPartSchema.safeParse(failed).success).toBe(true);
        const error = failed?.error;
        expect(typeof error).toBe("string");
        if (typeof error !== "string") throw new Error("the failed step carries no error text");
        expect(error.length).toBeGreaterThan(0);
    });

    // ── 10.11 Terminal billing close paths ─────────────────────────────

    it("10.11 success path closes charge with `ok` + revokes mandate workflow-completed", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);
        expect(result.status).toBe("completed");
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
    });

    it("a child that fails with the text budget_exceeded is a failed step, and the run does not wait", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", new Error("budget_exceeded")],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }], false), deps);

        expect(result.status).toBe("partial");
        expect(result.failedSteps).toEqual(["A"]);
        expect(result.completedSteps).toEqual(["B"]);
        expect(analysisWrites(pool)).toEqual([]);
        expect(pauseWrites(pool).recorded).toEqual([]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
    });

    it("a refused charge fails the run before a step starts, with the reason of the host", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({ pool, childResults: new Map() });
        const refusing: ExecuteAnalysisDeps = { ...deps, runCharge: { ...deps.runCharge, open: () => errAsync({ reason: "charge_refused", suspend: false }) } };

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), refusing);

        expect(result.status).toBe("failed");
        expect(dbosState.childInputs).toEqual([]);
        const statusWrite = pool.queries.find((q) => RUNS_STATUS_WRITE_ANY_CASE.test(q.text));
        expect(statusWrite?.values).toContain("failed");
        expect(statusWrite?.values).toContain("charge_refused");
        expect(analysisWrites(pool)).toEqual([]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-failed" }]);
    });

    it.each([
        ["a run that starts", undefined, ["approve-plan", "run_started", "step_completed", "run_completed"]],
        ["a run that the charge gate refuses", { reason: "charge_refused", suspend: false }, ["approve-plan", "run_completed"]],
    ])("emits the approval of the plan with the session of the run, first, for %s", async (_name, refusal, events) => {
        const { deps } = makeDeps({ pool: makeFakePool(WON_STATUS_WRITE), childResults: completeResults("A") });
        const emitted: { event: RunProvenanceEvent | SessionProvenanceEvent; session: ActSession }[] = [];
        const observed: ExecuteAnalysisDeps = {
            ...deps,
            runCharge: { ...deps.runCharge, open: () => (refusal === undefined ? okAsync(undefined) : errAsync(refusal)) },
            provenance: {
                emitRunEvent: (event, session) => emitted.push({ event, session }),
                emitSessionEvent: (event, session) => emitted.push({ event, session }),
            },
        };
        const approved = { ...input([{ id: "A" }], false), approval: { threadId: "th-1", atMs: 1_000, approvedBy: "u-1" } };

        await runExecuteAnalysisBody(approved, observed);

        const types: string[] = emitted.map(({ event }) => event.type);
        expect(types).toEqual(events);
        expect(emitted[0]).toEqual({
            event: { type: "approve-plan", analysisId: "a1", threadId: "th-1", planId: "p1", runId: "run-test", atMs: 1_000, approvedBy: "u-1" },
            session: approved.runSession,
        });
    });

    it("a refused charge with the suspend flag pauses the run at the gate, and the charge opens again after the resume", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        // The count of dispatched steps at each open of the charge.
        const dispatchedAtOpen: number[] = [];
        const refusingOnce: ExecuteAnalysisDeps = {
            ...deps,
            runCharge: {
                ...deps.runCharge,
                open: () => {
                    dispatchedAtOpen.push(dbosState.childInputs.length);
                    return dispatchedAtOpen.length === 1 ? errAsync({ reason: "no_funds", suspend: true }) : okAsync(undefined);
                },
            },
        };
        let runWritesAtWait: number | undefined;
        dbosState.onRecv = () => {
            runWritesAtWait = pool.queries.filter((q) => RUNS_STATUS_WRITE_ANY_CASE.test(q.text)).length;
        };
        await runInWorkflow();

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), refusingOnce);

        expect(dispatchedAtOpen).toEqual([0, 0]);
        expect(result.status).toBe("completed");
        expect(result.completedSteps).toEqual(["A"]);

        const { recorded, cleared } = pauseWrites(pool);
        expect(recorded).toHaveLength(1);
        const [workflowId, workId, workKind, waiter, analysisId, , threadId, userId, state, cause, attempt, retryAt, topic] =
            presentAt(recorded, 0).values ?? [];
        expect([workflowId, workId, workKind, waiter, analysisId, threadId, userId, state, attempt, retryAt]).toEqual([
            "run-test",
            "run-test",
            "run",
            JSON.stringify({ kind: "run" }),
            "a1",
            null,
            "u-1",
            "paused",
            0,
            null,
        ]);
        expect(cause).toBe(JSON.stringify({ kind: "host", reason: "no_funds" }));
        // The body waited on the topic of its row, and the run row was still `running` during the wait.
        expect(dbosState.recvTopics.filter((topic) => topic !== RUN_AGENT_OUTCOME_TOPIC)).toHaveLength(1);
        expect(topic).toBe(dbosState.recvTopics[0]);
        expect(runWritesAtWait).toBe(0);
        expect(cleared.map((q) => q.values)).toEqual([["run-test"]]);

        const pauses = record.emittedParts.filter((p) => p.type === "data-pause");
        expect(pauses).toMatchObject([
            {
                id: "run-test",
                workId: "run-test",
                workKind: "run",
                waiter: { kind: "run" },
                state: "paused",
                cause: { kind: "host", reason: "no_funds" },
                attempt: 0,
            },
            {
                id: "run-test",
                workId: "run-test",
                workKind: "run",
                waiter: { kind: "run" },
                state: "running",
                cause: { kind: "host", reason: "no_funds" },
                end: "resume",
            },
        ]);
        for (const part of pauses) expect(ChatPartSchema.safeParse(part).success).toBe(true);

        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        expect(analysisWrites(pool)).toEqual([]);
    });

    it("a refused charge with the suspend flag outside the body of a workflow fails, because no wait is possible there", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({ pool, childResults: new Map() });
        const refusing: ExecuteAnalysisDeps = { ...deps, runCharge: { ...deps.runCharge, open: () => errAsync({ reason: "no_funds", suspend: true }) } };

        await expect(runExecuteAnalysisBody(input([{ id: "A" }]), refusing)).rejects.toThrow("cannot wait outside the body of a workflow");

        expect(dbosState.childInputs).toEqual([]);
        expect(pauseWrites(pool).recorded).toEqual([]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "error" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-failed" }]);
    });

    // ── Synthesis outcome persisted to the run ledger ──────────────────
    //
    // The parent captures the synthesizer's classified outcome and records it on
    // `cortex_runs` via `setRunSynthesisOutcome` — a focused
    // `UPDATE cortex_runs SET synthesis_status = $1, synthesis_reason = $2, about_line = $3`. The
    // reads and writes of the synthesis are stubbed at the DBOS boundary, and a
    // scripted synthesizer gives the outcome (`scriptSynthesis`), so these assert the
    // workflow's persistence wiring: the recorded query text + values, and that
    // the write is absent when synthesis never ran.

    const synthesisWrites = (pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> =>
        pool.queries.filter((q) => SYNTHESIS_STATUS_WRITE.test(q.text));

    it("produced synthesis → records synthesis_status 'produced' with a null reason and the line about the analysis; run completed", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        scriptRunAgent({ kind: "produced" });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        expect(result.status).toBe("completed");
        const writes = synthesisWrites(pool);
        expect(writes.length).toBe(1);
        expect(presentAt(writes, 0).values).toEqual(["produced", null, "Interferon response of treated fibroblasts", "run-test"]);
    });

    it("produced synthesis with a line that the column refuses → records the outcome with no line", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({ pool, childResults: completeResults("A") });
        scriptRunAgent({ kind: "produced", aboutLine: "a".repeat(101) });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        expect(synthesisWrites(pool).map(({ values }) => values)).toEqual([["produced", null, null, "run-test"]]);
    });

    it("blocker synthesis → records synthesis_status 'skipped_blocker' with the reason; run still completed", async () => {
        const BLOCKER_REASON = "all step summaries were empty";
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        scriptRunAgent({ kind: "blocker", reason: BLOCKER_REASON });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        // A skipped synthesis does not fail the run — the steps still completed.
        expect(result.status).toBe("completed");
        const writes = synthesisWrites(pool);
        expect(writes.length).toBe(1);
        expect(presentAt(writes, 0).values).toEqual(["skipped_blocker", BLOCKER_REASON, null, "run-test"]);
    });

    it("a run agent that failed before the end of the steps → records synthesis_status 'failed' with its reason before the throw", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        scriptRunAgent({ kind: "failed", reason: "synth boom", beforeStepsEnded: true });

        await expect(runExecuteAnalysisBody(input([{ id: "A" }]), deps)).rejects.toThrow("synth boom");

        // The terminal block persists the failure outcome even though the body
        // throws afterward to drive the workflow record to ERROR.
        const writes = synthesisWrites(pool);
        expect(writes.length).toBe(1);
        expect(presentAt(writes, 0).values).toEqual(["failed", "synth boom", null, "run-test"]);
    });

    it("synthesis disabled → no synthesis_status write (ledger columns stay NULL) even when a step completed", async () => {
        const pool = makeFakePool();
        // Ad hoc execution explicitly disables synthesis in its durable input.
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        expect(result.status).toBe("completed");
        expect(synthesisWrites(pool)).toEqual([]);
    });

    // ── The run-phase `synthesis` ledger row ───────────────────────────
    //
    // The parent seeds a reserved `synthesis` row with the DAG, marks it running
    // around the synthesis, and stamps its terminal status from
    // the classified outcome BEFORE the run row's own terminal write (the
    // step-execution-tracking spec). The fake pool records every query in
    // order, so "the run row was still `running` when the step row's terminal
    // write executed" is asserted from the write timeline itself — the
    // point-in-time ledger state, not a call-count.

    /** The one seed insert (`ON CONFLICT … DO NOTHING`) — its VALUES are 6-wide row tuples. */
    const seedWrites = (pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> =>
        pool.queries.filter((q) => STEP_SEED_INSERT.test(q.text) && ON_CONFLICT_DO_NOTHING.test(q.text));

    /** The mark-running upsert (`ON CONFLICT … DO UPDATE`) for the synthesis row. */
    const synthesisMarkRunning = (pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> =>
        pool.queries.filter((q) => STEP_SEED_INSERT.test(q.text) && ON_CONFLICT_DO_UPDATE.test(q.text) && (q.values ?? []).includes("synthesis"));

    /** The synthesis row's terminal `updateStepExecution` write (`SET status = $1`). */
    const synthesisStepUpdates = (pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> =>
        pool.queries.filter((q) => STEP_STATUS_WRITE_PARAM.test(q.text) && (q.values ?? []).includes("synthesis"));

    /** The end of the open steps of the run. */
    const openStepsEnds = (pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> => pool.queries.filter((q) => OPEN_STEPS_END.test(q.text));

    /** The run row's status write (`updateRunStatus`). */
    const runStatusWrites = (pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> =>
        pool.queries.filter((q) => RUN_STATUS_WRITE_PARAM.test(q.text));

    it("seeds the synthesis row with the DAG, last wave, when synthesis is enabled", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });
        scriptRunAgent({ kind: "produced" });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);

        const seeds = seedWrites(pool);
        expect(seeds.length).toBe(1);
        const values = [...(presentAt(seeds, 0).values ?? [])];
        // 2 DAG rows + the synthesis row, 6 values per tuple (runId, stepId, analysisId, wave, agentId, reusedFromRunId).
        expect(values.length).toBe(18);
        const at = values.indexOf("synthesis");
        expect(at).toBeGreaterThan(-1);
        // A is level 0, B level 1 → the synthesis row's wave sits after every DAG level.
        expect(values[at + 2]).toBe(2);
        expect(values[at + 3]).toBe("runner");
    });

    it("does not seed a synthesis row when synthesis is disabled", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        const seeds = seedWrites(pool);
        expect(seeds.length).toBe(1);
        const values = [...(presentAt(seeds, 0).values ?? [])];
        expect(values.length).toBe(6);
        expect(values).not.toContain("synthesis");
    });

    it("marks the row running, then stamps it completed BEFORE the run row's terminal write", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        scriptRunAgent({ kind: "produced" });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        const marks = synthesisMarkRunning(pool);
        expect(marks.length).toBe(1);
        expect(presentAt(marks, 0).values).toContain("runner");

        const updates = synthesisStepUpdates(pool);
        expect(updates.length).toBe(1);
        const [status, durationMs, error, runId, stepId] = presentAt(updates, 0).values ?? [];
        expect(status).toBe("completed");
        expect(presentAt(updates, 0).text).toContain("completed_at = ");
        // The run agent ends the run between the two bracketing DBOS.now() reads, thus one tick elapses.
        expect(durationMs).toBe(FAKE_CLOCK_STEP_MS);
        expect(error).toBeNull();
        expect(runId).toBe("run-test");
        expect(stepId).toBe("synthesis");

        // Ordering: at the moment the step row's terminal write executed, no run-row
        // status write had been recorded — the run row was still `running`.
        const stepIdx = pool.queries.indexOf(presentAt(updates, 0));
        const runWrites = runStatusWrites(pool);
        expect(runWrites.length).toBe(1);
        expect(stepIdx).toBeLessThan(pool.queries.indexOf(presentAt(runWrites, 0)));
    });

    it("skipped_no_summaries → row skipped; skipped_blocker → row blocked with the reason", async () => {
        for (const [outcome, reason, expectStatus] of [
            ["skipped_no_summaries", null, "skipped"],
            ["skipped_blocker", "all step summaries were empty", "blocked"],
        ] as const) {
            const pool = makeFakePool();
            const { deps } = makeDeps({
                pool,
                childResults: completeResults("A"),
            });
            scriptRunAgent(reason === null ? { kind: "no-summaries" } : { kind: "blocker", reason });

            await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

            const updates = synthesisStepUpdates(pool);
            expect(updates.length).toBe(1);
            const values = [...(presentAt(updates, 0).values ?? [])];
            expect(values[0]).toBe(expectStatus);
            // The blocker's reason rides the blocked_reason column (before runId/stepId).
            if (outcome === "skipped_blocker") expect(values[values.length - 3]).toBe(reason);
        }
    });

    it("a failed synthesis → row failed with the same reason as cortex_runs, stamped before the run row", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        scriptRunAgent({ kind: "failed", reason: "synth boom" });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        const updates = synthesisStepUpdates(pool);
        expect(updates.length).toBe(1);
        const [status, , error] = presentAt(updates, 0).values ?? [];
        expect(status).toBe("failed");
        expect(error).toBe("synth boom");
        const runWrites = runStatusWrites(pool);
        expect(runWrites.length).toBe(1);
        expect(pool.queries.indexOf(presentAt(updates, 0))).toBeLessThan(pool.queries.indexOf(presentAt(runWrites, 0)));
    });

    it("a cancel at the end of the steps re-propagates with the row untouched and no outcome persisted", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        dbosState.throwErrorOnStep.set("run-agent.steps-ended", new DBOSErrors.DBOSWorkflowCancelledError("run-test"));

        await expect(runExecuteAnalysisBody(input([{ id: "A" }]), deps)).rejects.toThrow("has been cancelled");

        // No terminal stamp, no cortex_runs synthesis outcome, no run-status write at all —
        // both ledgers stay `running` under the CANCELLED workflow.
        expect(synthesisMarkRunning(pool)).toEqual([]);
        expect(synthesisStepUpdates(pool)).toEqual([]);
        expect(synthesisWrites(pool)).toEqual([]);
        expect(runStatusWrites(pool)).toEqual([]);
    });

    it("gate never passes (no summary) → no mark-running; the open steps end", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "failed", durationMs: 1, finishReason: null, error: "step died" }]]),
        });
        scriptRunAgent({ kind: "no-summaries" });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        expect(result.status).toBe("failed");
        expect(synthesisMarkRunning(pool)).toEqual([]);
        expect(synthesisStepUpdates(pool)).toEqual([]);
        // The end of the open steps finalizes the seeded synthesis row.
        expect(openStepsEnds(pool)).toHaveLength(1);
    });

    // ── Pending seed + end of the open steps ──────────────────────────────────

    it("seeds every plan step as pending at run start", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }], false), deps);

        const seeds = pool.queries.filter((q) => STEP_SEED_INSERT.test(q.text) && q.text.includes("'pending'"));
        expect(seeds.length).toBe(1);
        // One 6-value tuple per step (runId, stepId, analysisId, wave, agentId, reusedFromRunId);
        // B's wave is 1 (depends on A), and each row keeps the agent id of the step.
        expect(presentAt(seeds, 0).values).toEqual(["run-test", "A", "a1", 0, "agent-x", null, "run-test", "B", "a1", 1, "agent-x", null]);
        expect(presentAt(seeds, 0).text).toContain("ON CONFLICT (run_id, step_id) DO NOTHING");
    });

    it("the open steps of an all-failed run end, and its charge closes with an error", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }]]),
        });

        // B depends on the failed A and is never dispatched, thus only the end of the
        // open steps ends its row. Nothing completed, so the run is failed.
        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);
        expect(result.status).toBe("failed");
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "error" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-failed" }]);

        const ends = openStepsEnds(pool);
        expect(ends).toHaveLength(1);
        expect(presentAt(ends, 0).values).toEqual(["run-test", "The step stopped before it recorded its end.", ["A", "synthesis"]]);
    });

    // ── 10.14 No conversation-thread write ─────────────────────────────

    it("10.14 collectAndComplete writes nothing to the conversation thread", async () => {
        const pool = makeFakePool();
        const { deps, record } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);
        // The deps surface has no thread-write call. If a future change adds
        // one to collectAndComplete this assertion must fail.
        expect(record.threadWrites).toEqual([]);
    });

    // ── Run-lifecycle provenance callback ──────────────────────────────

    it("without the run emit the run completes (absent member changes nothing)", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        expect(deps.provenance).toBeUndefined();
        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);
        expect(result.status).toBe("completed");
    });

    it("the run emit collects run_started, step_completed, then run_completed on the success path with stub-sourced times", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const events: RunProvenanceEvent[] = [];
        const { deps } = makeDeps({
            pool,
            emitRunEvent: (e) => events.push(e),
            childResults: completeResults("A"),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        expect(result.status).toBe("completed");
        // Clock reads, in body order: startedAtMs, the dispatch of step A, step-A settlement, terminal.
        // Every `atMs` is a stub value (far below any real `Date.now()`), and the
        // run duration is the terminal read minus the start read.
        expect(events).toEqual([
            { type: "run_started", analysisId: "a1", runId: "run-test", planSummary: "test plan", stepCount: 1, atMs: FAKE_CLOCK_BASE_MS },
            {
                type: "step_completed",
                analysisId: "a1",
                runId: "run-test",
                stepId: "A",
                status: "completed",
                durationMs: 1,
                agent: STEP_AGENT,
                models: [{ model: null }],
                atMs: FAKE_CLOCK_BASE_MS + 2 * FAKE_CLOCK_STEP_MS,
            },
            {
                type: "run_completed",
                analysisId: "a1",
                runId: "run-test",
                status: "completed",
                atMs: FAKE_CLOCK_BASE_MS + 3 * FAKE_CLOCK_STEP_MS,
                durationMs: 3 * FAKE_CLOCK_STEP_MS,
            },
        ]);
    });

    it("the run emit gives step_completed(failed) and run_completed(failed) on the failed path", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const events: RunProvenanceEvent[] = [];
        const { deps } = makeDeps({
            pool,
            emitRunEvent: (e) => events.push(e),
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }]]),
        });
        scriptRunAgent({ kind: "no-summaries" });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        expect(result.status).toBe("failed");
        expect(events).toEqual([
            { type: "run_started", analysisId: "a1", runId: "run-test", planSummary: "test plan", stepCount: 1, atMs: FAKE_CLOCK_BASE_MS },
            {
                type: "step_completed",
                analysisId: "a1",
                runId: "run-test",
                stepId: "A",
                status: "failed",
                agent: STEP_AGENT,
                durationMs: 1,
                models: [{ model: null }],
                atMs: FAKE_CLOCK_BASE_MS + 2 * FAKE_CLOCK_STEP_MS,
            },
            {
                type: "run_completed",
                analysisId: "a1",
                runId: "run-test",
                status: "failed",
                atMs: FAKE_CLOCK_BASE_MS + 3 * FAKE_CLOCK_STEP_MS,
                durationMs: 3 * FAKE_CLOCK_STEP_MS,
            },
        ]);
    });

    it("step_completed records completed/failed/canceled per settled child; a never-dispatched dependent emits nothing", async () => {
        const pool = makeFakePool();
        const events: RunProvenanceEvent[] = [];
        // A/B/C dispatch together at level 0; D depends on the failing B. A
        // completes, B fails (siblings are NOT cancelled — C's canceled result
        // models an operator cancel landing on C mid-flight), and C settles
        // canceled. D is never dispatched because its dependency failed.
        const { deps } = makeDeps({
            pool,
            emitRunEvent: (e) => events.push(e),
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 5, finishReason: "stop", error: null }],
                ["B", { status: "failed", durationMs: 7, finishReason: null, error: "boom" }],
                ["C", { status: "canceled", durationMs: 3, finishReason: null, error: null }],
                // D intentionally has no configured result: if it were ever
                // dispatched the startWorkflow mock would throw and fail the test.
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D", depends_on: ["B"] }]), deps);

        expect(result.status).toBe("partial");

        // Map each settled step to its emitted terminal status.
        const stepStatusById = new Map(events.flatMap((e) => (e.type === "step_completed" ? [[e.stepId, e.status] as const] : [])));
        expect(stepStatusById.get("A")).toBe("completed");
        expect(stepStatusById.get("B")).toBe("failed");
        expect(stepStatusById.get("C")).toBe("canceled");
        // The dependent that never executed produces no step activity.
        expect(stepStatusById.has("D")).toBe(false);

        // The complete step carries the child's durable duration; the canceled
        // one does too; every step `atMs` is a stub value.
        const stepEvents = events.flatMap((e) => (e.type === "step_completed" ? [e] : []));
        expect(stepEvents).toHaveLength(3);
        for (const e of stepEvents) expect(e.atMs).toBeGreaterThanOrEqual(FAKE_CLOCK_BASE_MS);
        const a = presentFind(stepEvents, (e) => e.stepId === "A");
        expect(a.durationMs).toBe(5);
    });

    it("a zero-artifact completed step still emits step_completed(completed) — settlement is registration-independent", async () => {
        const pool = makeFakePool();
        const events: RunProvenanceEvent[] = [];
        // Body-level settlement observes only the child's status — there is no
        // ArtifactRegistry in this path, so a step producing no artifact still
        // yields a `step_completed(completed)`.
        const { deps } = makeDeps({
            pool,
            emitRunEvent: (e) => events.push(e),
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "complete", durationMs: 2, finishReason: "stop", error: null }]]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        expect(result.status).toBe("completed");
        const stepEvents = events.flatMap((e) => (e.type === "step_completed" ? [e] : []));
        expect(stepEvents).toHaveLength(1);
        expect(presentAt(stepEvents, 0).status).toBe("completed");
    });

    it("a DBOS-recovery re-execution re-emits identical timestamps (values come from the checkpointed clock, not Date.now())", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const events: RunProvenanceEvent[] = [];
        const { deps } = makeDeps({
            pool,
            emitRunEvent: (e) => events.push(e),
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 4, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 6, finishReason: "stop", error: null }],
            ]),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);
        const firstRun = [...events];

        // Simulate recovery: the checkpointed clock re-reads the SAME recorded
        // values. Reset the fake clock and per-run capture to base, then re-run
        // the identical body. A wall clock would advance between runs; the stub
        // does not — so identical timestamps prove the values are clock-sourced.
        dbosState.nowMs = FAKE_CLOCK_BASE_MS;
        dbosState.pendingHandles = new Map();
        dbosState.cancelled = new Set();
        dbosState.emittedParts.length = 0;
        events.length = 0;

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

        expect(events).toEqual(firstRun);
        // The two run boundaries and both step settlements all carry stub times.
        for (const e of events) expect(e.atMs).toBeGreaterThanOrEqual(FAKE_CLOCK_BASE_MS);
    });

    it("every emit site delivers the workflow input's runSession alongside the event", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const events: RunProvenanceEvent[] = [];
        const sessions: AgentSession[] = [];
        const { deps } = makeDeps({
            pool,
            emitRunEvent: (e, s) => {
                events.push(e);
                sessions.push(s);
            },
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "failed", durationMs: 2, finishReason: null, error: "boom" }],
            ]),
        });

        const inp = input([{ id: "A" }, { id: "B" }], false);
        await runExecuteAnalysisBody(inp, deps);

        // Every arm — the run start, both step settlements, the terminal — rides
        // with a session, and each captured session is the exact durable-input
        // bundle: the same object, never a copy and never a re-mint.
        expect(events.map((e) => e.type)).toEqual(["run_started", "step_completed", "step_completed", "run_completed"]);
        expect(sessions).toHaveLength(events.length);
        for (const s of sessions) expect(s).toBe(inp.runSession);
    });

    it("a throwing run emit does not fail the run", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            emitRunEvent: () => {
                throw new Error("observer boom");
            },
            childResults: completeResults("A"),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);
        expect(result.status).toBe("completed");
    });
});

describe("executeAnalysis run end ownership", () => {
    const completeA = (): Map<string, SandboxStepResult | Error> => completeResults("A");
    const terminalAtMs = FAKE_CLOCK_BASE_MS + 3 * FAKE_CLOCK_STEP_MS;

    /** Collects each run end into the timeline of the pool, so a test can place it between two queries. */
    function recordRunEnds(pool: FakePool, events: RunProvenanceEvent[]): (event: RunProvenanceEvent) => void {
        return (event) => {
            if (event.type !== "run_completed") return;
            events.push(event);
            pool.queries.push({ text: "EMIT run_completed" });
        };
    }

    const cancelError = (): Error => new DBOSErrors.DBOSWorkflowCancelledError("run-test");

    /** Runs a completed run over the pool, and records how many closes and revokes came before each run end. */
    async function runWithEndOrder(pool: FakePool, logger?: CapturingLogger) {
        const events: RunProvenanceEvent[] = [];
        const order: string[] = [];
        const { deps, record } = makeDeps({
            pool,
            emitRunEvent: (event) => {
                if (event.type === "run_completed")
                    order.push(`emit after ${record.chargeCloseCalls.length} close and ${record.mandateRevokeCalls.length} revoke`);
                recordRunEnds(pool, events)(event);
            },
            childResults: completeA(),
        });
        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), logger ? { ...deps, logger } : deps);
        return { result, events, order, record };
    }

    it("a won status write emits one run end between the UPDATE and the COMMIT, then closes the charge and revokes inside the same step after the COMMIT", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const events: RunProvenanceEvent[] = [];
        const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
        const marked: ExecuteAnalysisDeps = {
            ...deps,
            runCharge: {
                ...deps.runCharge,
                close: (args) => {
                    pool.queries.push({ text: "CLOSE charge" });
                    return deps.runCharge.close(args);
                },
            },
            runAuthorizer: {
                ...deps.runAuthorizer,
                revoke: (authorization, reason) => {
                    pool.queries.push({ text: "REVOKE authorization" });
                    return deps.runAuthorizer.revoke(authorization, reason);
                },
            },
        };
        // The separate steps cannot run: a close or a revoke that happens proves that the status step did it.
        dbosState.throwErrorOnStep.set("close-running-charge", cancelError());
        dbosState.throwErrorOnStep.set("revoke-run-auth", cancelError());

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), marked);

        expect(result.status).toBe("completed");
        expect(events).toEqual([
            { type: "run_completed", analysisId: "a1", runId: "run-test", status: "completed", atMs: terminalAtMs, durationMs: 3 * FAKE_CLOCK_STEP_MS },
        ]);
        const timeline = pool.queries.map((q) => collapseWhitespace(q.text));
        const write = timeline.findIndex((text) => text.startsWith(RUN_STATUS_WRITE));
        const emit = timeline.indexOf("EMIT run_completed");
        const commit = timeline.indexOf("COMMIT");
        expect(write).toBeGreaterThan(timeline.indexOf("BEGIN"));
        expect(emit).toBeGreaterThan(write);
        expect(commit).toBeGreaterThan(emit);
        expect(timeline.indexOf("CLOSE charge")).toBeGreaterThan(commit);
        expect(timeline.indexOf("REVOKE authorization")).toBeGreaterThan(commit);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
    });

    it("a write that the canceler refused emits no run end and closes no charge, because close-running-charge throws the engine cancel", async () => {
        const pool = makeFakePool();
        const events: RunProvenanceEvent[] = [];
        const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
        dbosState.throwErrorOnStep.set("close-running-charge", cancelError());

        await expect(runExecuteAnalysisBody(input([{ id: "A" }], false), deps)).rejects.toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);

        expect(events).toEqual([]);
        expect(record.chargeCloseCalls).toEqual([]);
        expect(record.mandateRevokeCalls).toEqual([]);
    });

    it("a recovery after the own write landed closes the charge, emits the run end with the clock read of the first execution, and then revokes", async () => {
        const { result, events, order, record } = await runWithEndOrder(makeFakePool());

        expect(result.status).toBe("completed");
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        expect(order).toEqual(["emit after 1 close and 0 revoke"]);
        expect(events).toEqual([
            { type: "run_completed", analysisId: "a1", runId: "run-test", status: "completed", atMs: terminalAtMs, durationMs: 3 * FAKE_CLOCK_STEP_MS },
        ]);
    });

    it("a replay of a won step from the cache emits the run end again and does not close or revoke again", async () => {
        const pool = makeFakePool();
        const events: RunProvenanceEvent[] = [];
        const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
        dbosState.resultOnStep.set("persist-final-status", "won");

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        expect(result.status).toBe("completed");
        expect(events).toEqual([
            { type: "run_completed", analysisId: "a1", runId: "run-test", status: "completed", atMs: terminalAtMs, durationMs: 3 * FAKE_CLOCK_STEP_MS },
        ]);
        expect(record.chargeCloseCalls).toEqual([]);
        expect(record.mandateRevokeCalls).toEqual([]);
    });

    it("a replay of the revoke step from the cache emits the run end again and does not close or revoke again", async () => {
        const pool = makeFakePool();
        const events: RunProvenanceEvent[] = [];
        const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
        dbosState.resultOnStep.set("persist-final-status", "refused");
        dbosState.resultOnStep.set("close-running-charge", true);
        dbosState.resultOnStep.set("revoke-run-auth", true);

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        expect(result.status).toBe("completed");
        expect(events).toEqual([
            { type: "run_completed", analysisId: "a1", runId: "run-test", status: "completed", atMs: terminalAtMs, durationMs: 3 * FAKE_CLOCK_STEP_MS },
        ]);
        expect(record.chargeCloseCalls).toEqual([]);
        expect(record.mandateRevokeCalls).toEqual([]);
    });

    it("a cancel after the charge close of a failed write emits no run end", async () => {
        const pool = makeFakePool({ [RUN_STATUS_WRITE]: REFUSED });
        const events: RunProvenanceEvent[] = [];
        const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
        dbosState.throwErrorOnStep.set("revoke-run-auth", cancelError());

        await expect(runExecuteAnalysisBody(input([{ id: "A" }], false), deps)).rejects.toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);

        expect(events).toEqual([]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([]);
        expect(dbosState.events).toEqual([]);
    });

    it("a failed status write logs the failure, closes the charge, emits one run end, and then revokes", async () => {
        const logger = createCapturingLogger();
        const { result, events, order, record } = await runWithEndOrder(makeFakePool({ [RUN_STATUS_WRITE]: REFUSED }), logger);

        expect(result.status).toBe("completed");
        expect(order).toEqual(["emit after 1 close and 0 revoke"]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: "run_completed", status: "completed", atMs: terminalAtMs });
        const failure = logger.records.find((r) => r.level === "error" && r.fields.runId === "run-test" && r.fields.status === "completed");
        expect(failure).toBeDefined();
    });

    it("a COMMIT failure after the emit in the transaction logs the write failure, closes the charge and revokes in their own steps, and emits no second run end", async () => {
        const pool = makeFakePool({ ...WON_STATUS_WRITE, COMMIT: REFUSED });
        const logger = createCapturingLogger();
        const { result, events, order, record } = await runWithEndOrder(pool, logger);

        expect(result.status).toBe("completed");
        expect(order).toEqual(["emit after 0 close and 0 revoke"]);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ type: "run_completed", status: "completed", atMs: terminalAtMs });
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        const timeline = pool.queries.map((q) => collapseWhitespace(q.text));
        expect(timeline.indexOf("EMIT run_completed")).toBeLessThan(timeline.indexOf("COMMIT"));
        const failure = logger.records.find((r) => r.level === "error" && r.msg.endsWith("ledger write failed") && r.fields.status === "completed");
        expect(failure).toBeDefined();
    });

    describe("the status write retries and records a run end it owns", () => {
        const statusWrites = (pool: FakePool) => pool.queries.filter((q) => collapseWhitespace(q.text).startsWith(RUN_STATUS_WRITE));
        const failsOnce = { [RUN_STATUS_WRITE]: (call: number) => (call === 0 ? new Error("connection reset") : [{}]) };
        const alwaysFails = { [RUN_STATUS_WRITE]: REFUSED };
        const commitFailsOnce = { ...WON_STATUS_WRITE, COMMIT: (call: number) => (call === 0 ? new Error("commit failed") : []) };

        /** The separate steps cannot run: a close or a revoke that happens proves that the status step did it. */
        function blockSeparateRunEndSteps(): void {
            dbosState.throwErrorOnStep.set("close-running-charge", cancelError());
            dbosState.throwErrorOnStep.set("revoke-run-auth", cancelError());
        }

        it("a transient failure of the status write retries, and the step closes the charge and revokes", async () => {
            const pool = makeFakePool(failsOnce);
            const events: RunProvenanceEvent[] = [];
            const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
            blockSeparateRunEndSteps();

            const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

            expect(result.status).toBe("completed");
            expect(statusWrites(pool)).toHaveLength(2);
            expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
            expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
            expect(events).toHaveLength(1);
            expect(dbosState.events).toEqual([]);
        });

        it("a failed commit after the emit does not emit again on the next attempt", async () => {
            const pool = makeFakePool(commitFailsOnce);
            const events: RunProvenanceEvent[] = [];
            const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
            blockSeparateRunEndSteps();

            const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

            expect(result.status).toBe("completed");
            expect(statusWrites(pool)).toHaveLength(2);
            expect(events).toHaveLength(1);
            expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
            expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        });

        it("a cancel before the next attempt stops the retries and the run end", async () => {
            const pool = makeFakePool(failsOnce);
            const events: RunProvenanceEvent[] = [];
            const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
            dbosState.cancelBeforeAttempt.set("persist-final-status", 2);

            await expect(runExecuteAnalysisBody(input([{ id: "A" }], false), deps)).rejects.toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);

            expect(statusWrites(pool)).toHaveLength(1);
            expect(events).toEqual([]);
            expect(record.chargeCloseCalls).toEqual([]);
            expect(record.mandateRevokeCalls).toEqual([]);
            expect(dbosState.events).toEqual([]);
        });

        it("a failed commit after the emit, then a cancel, keeps two run ends: the body records no run end", async () => {
            const pool = makeFakePool(commitFailsOnce);
            const events: RunProvenanceEvent[] = [];
            const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
            dbosState.cancelBeforeAttempt.set("persist-final-status", 2);

            await expect(runExecuteAnalysisBody(input([{ id: "A" }], false), deps)).rejects.toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);

            expect(events).toHaveLength(1);
            expect(record.chargeCloseCalls).toEqual([]);
            expect(record.mandateRevokeCalls).toEqual([]);
            expect(dbosState.events).toEqual([]);
        });

        it("a status write that the database refuses for good has five tries, and the body closes the charge, revokes, and emits one run end", async () => {
            const pool = makeFakePool(alwaysFails);
            const events: RunProvenanceEvent[] = [];
            const logger = createCapturingLogger();
            const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });

            const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), { ...deps, logger });

            expect(result.status).toBe("completed");
            expect(statusWrites(pool)).toHaveLength(5);
            expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
            expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
            expect(events).toHaveLength(1);
            const failures = logger.records.filter((r) => r.level === "error" && r.msg.endsWith("ledger write failed"));
            expect(failures).toHaveLength(1);
            expect(presentAt(failures, 0).fields).toMatchObject({ runId: "run-test", status: "completed" });
        });

        it("a status write waits for a database that is away for longer than some tries, and then the step owns the run end", async () => {
            const pool = makeFakePool({ [RUN_STATUS_WRITE]: (call: number) => (call < 20 ? new Error("connection reset") : [{}]) });
            const events: RunProvenanceEvent[] = [];
            const logger = createCapturingLogger();
            const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
            blockSeparateRunEndSteps();

            await runExecuteAnalysisBody(input([{ id: "A" }], false), { ...deps, logger });

            expect(statusWrites(pool)).toHaveLength(21);
            expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
            expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
            expect(events).toHaveLength(1);
            expect(dbosState.events).toEqual([]);
            const tries = logger.records.filter((r) => r.msg.includes("ledger write failed"));
            expect(tries.map(({ level }) => level)).toEqual(Array.from({ length: 20 }, () => "warn"));
        });

        it("a status write passes at the fifth try of an error that no rule knows, also after a long wait for the database", async () => {
            const pool = makeFakePool({ [RUN_STATUS_WRITE]: (call: number) => (call < 20 ? new Error("connection reset") : call < 24 ? REFUSED : [{}]) });
            const events: RunProvenanceEvent[] = [];
            const { deps, record } = makeDeps({ pool, emitRunEvent: recordRunEnds(pool, events), childResults: completeA() });
            blockSeparateRunEndSteps();

            await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

            expect(statusWrites(pool)).toHaveLength(25);
            expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
            expect(events).toHaveLength(1);
            expect(dbosState.events).toEqual([]);
        });

        it("the waits between the tries start at one second, and each one is two times longer, up to ten seconds", async () => {
            const { deps } = makeDeps({ pool: makeFakePool(WON_STATUS_WRITE), childResults: completeA() });

            await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

            const waits = { maxAttempts: Infinity, intervalSeconds: 1, backoffRate: 2, maxIntervalSeconds: 10 };
            expect(dbosState.stepConfigs.get("persist-final-status")).toMatchObject(waits);
        });

        it("a failed status write records the status, the error, and the results of the close and the revoke after the emit and the revoke", async () => {
            const pool = makeFakePool(alwaysFails);
            const { deps } = makeDeps({
                pool,
                emitRunEvent: (event) => {
                    if (event.type === "run_completed") dbosState.timeline.push("emit run_completed");
                },
                childResults: completeA(),
            });
            const marked: ExecuteAnalysisDeps = {
                ...deps,
                runCharge: {
                    ...deps.runCharge,
                    close: (args) => {
                        dbosState.timeline.push("close charge");
                        return deps.runCharge.close(args);
                    },
                },
                runAuthorizer: {
                    ...deps.runAuthorizer,
                    revoke: (authorization, reason) => {
                        dbosState.timeline.push("revoke authorization");
                        return deps.runAuthorizer.revoke(authorization, reason);
                    },
                },
            };

            await runExecuteAnalysisBody(input([{ id: "A" }], false), marked);

            expect(dbosState.events).toEqual([{ key: RUN_END_EVENT_KEY, value: { status: "completed", error: null, closed: true, revoked: true } }]);
            expect(dbosState.timeline).toEqual(["close charge", "emit run_completed", "revoke authorization", `setEvent ${RUN_END_EVENT_KEY}`]);
        });

        it("a failed status write records the failed result of the charge close", async () => {
            const pool = makeFakePool(alwaysFails);
            const { deps } = makeDeps({ pool, childResults: completeA() });
            const refusing: ExecuteAnalysisDeps = { ...deps, runCharge: { ...deps.runCharge, close: () => errAsync({ reason: "host down" }) } };

            await runExecuteAnalysisBody(input([{ id: "A" }], false), refusing);

            expect(dbosState.events).toEqual([{ key: RUN_END_EVENT_KEY, value: { status: "completed", error: null, closed: false, revoked: true } }]);
        });

        it("a won status write records no run end", async () => {
            const pool = makeFakePool(WON_STATUS_WRITE);
            const { deps } = makeDeps({ pool, childResults: completeA() });

            await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

            expect(dbosState.events).toEqual([]);
        });

        it("a refused status write that the body completes records no run end", async () => {
            const pool = makeFakePool();
            const { deps, record } = makeDeps({ pool, childResults: completeA() });

            await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

            expect(record.chargeCloseCalls).toHaveLength(1);
            expect(dbosState.events).toEqual([]);
        });

        it("a failed record of the run end is logged, and the body still ends the open steps", async () => {
            const pool = makeFakePool(alwaysFails);
            const logger = createCapturingLogger();
            const { deps } = makeDeps({ pool, childResults: completeA() });
            dbosState.setEventError = new Error("event store down");

            const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), { ...deps, logger });

            expect(result.status).toBe("completed");
            expect(pool.queries.some((q) => OPEN_STEPS_END.test(q.text))).toBe(true);
            const failure = logger.records.find((r) => r.level === "error" && JSON.stringify(r.fields).includes("event store down"));
            expect(failure).toBeDefined();
        });

        it("a cancel during the record of the run end reaches DBOS unchanged", async () => {
            const pool = makeFakePool(alwaysFails);
            const { deps } = makeDeps({ pool, childResults: completeA() });
            dbosState.setEventError = cancelError();

            await expect(runExecuteAnalysisBody(input([{ id: "A" }], false), deps)).rejects.toBeInstanceOf(DBOSErrors.DBOSWorkflowCancelledError);
        });

        it("a failed status write does not mask the failure of the run agent, and the record carries the failed status and its error", async () => {
            const pool = makeFakePool(alwaysFails);
            const { deps } = makeDeps({ pool, childResults: completeA() });
            scriptRunAgent({ kind: "failed", reason: "synth boom", beforeStepsEnded: true });

            await expect(runExecuteAnalysisBody(input([{ id: "A" }]), deps)).rejects.toThrow("synth boom");

            expect(dbosState.events).toEqual([
                { key: RUN_END_EVENT_KEY, value: { status: "failed", error: "run-agent-failed: synth boom", closed: true, revoked: true } },
            ]);
        });
    });
});

// ── Dispatch-time seed composition ───────────────────────────────────

describe("executeAnalysis child seed", () => {
    it("dispatches each child with a seed composed from its plan step, not a prompt frozen in the workflow input", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);
        expect(result.status).toBe("completed");

        const seedB = presentFind(dbosState.childInputs, (i) => i.stepId === "B").prompt;
        // The task fields the plan step carries.
        expect(seedB).toContain("question B");
        expect(seedB).toContain("criterion B");
        // The step's in-sandbox workspace frame, resolved from the run coordinates.
        expect(seedB).toContain("/a1/runs/run-test/B");
        expect(seedB).toContain("/a1");
        // A completed and wrote no summary, thus the seed of its dependent says so.
        expect(seedB).toContain("### A (");
        expect(seedB).toContain("This step completed, but its summary is missing.");
    });

    it("fails the step dispatch when the plan data for a step is missing from the workflow input", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });

        const bad: ExecuteAnalysisInput = { ...input([{ id: "A" }]), planStepById: {} };
        await expect(runExecuteAnalysisBody(bad, deps)).rejects.toThrow("missing from planStepById");
    });
});

describe("executeAnalysis child input projection", () => {
    it("carries each step's declared dependencies into the child input", async () => {
        // The child seeds its lineage collector from this field, and lineage
        // classification admits a same-run sibling edge only on declaration —
        // so a dropped projection here silently deletes every upstream edge.
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);
        expect(result.status).toBe("completed");

        expect(presentFind(dbosState.childInputs, (i) => i.stepId === "A").dependsOn).toEqual([]);
        expect(presentFind(dbosState.childInputs, (i) => i.stepId === "B").dependsOn).toEqual(["A"]);
    });

    it("carries the template binding composed beside the seed into the child input of a grounded step, and none into an ungrounded one", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            knowledge: fakeKnowledgeClient().client,
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
        });
        const base = input([{ id: "A" }, { id: "B", depends_on: ["A"] }]);
        const grounded: ExecuteAnalysisInput = {
            ...base,
            planStepById: {
                ...base.planStepById,
                B: {
                    ...presentGet(base.planStepById, "B"),
                    kind: "template",
                    grounding: {
                        status: "grounded",
                        snapshot: "sha256:71ac",
                        claims: ["R-0001@e7d0"],
                        template: "tpl-deseq2-two-group@1.0.0",
                        settings: [{ step: "differential_expression", name: "lfc_shrink", value: "apeglm", source: "doi:10.1093/bioinformatics/bty895" }],
                        reason: "DESeq2 Wald per R-0001@e7d0",
                    },
                },
            },
        };

        const view = { id: "R-0001@e7d0", snapshot: "sha256:71ac", title: "Shrink the effect sizes", statement: "s", strength: "consensus", evidence: [] };
        const result = await runExecuteAnalysisBody({ ...grounded, claims: [view, { ...view, snapshot: "sha256:9999" }] }, deps);
        expect(result.status).toBe("completed");

        const childB = presentFind(dbosState.childInputs, (i) => i.stepId === "B");
        // The child of the template step gets its template and the binding of the plan settings, and the claim title rides in the seed.
        expect(childB.template?.ref).toBe("tpl-deseq2-two-group@1.0.0");
        expect(childB.prompt).toContain("Shrink the effect sizes");
        expect(childB.template?.binding).toEqual({
            template: "tpl-deseq2-two-group@1.0.0",
            slots: { lfc_shrink: "apeglm" },
            sources: { lfc_shrink: "doi:10.1093/bioinformatics/bty895" },
            step: "B",
            claims: ["R-0001@e7d0"],
            snapshot: "sha256:71ac",
            local: contractAnswer().parameters.filter((slot) => slot.local === true),
            adaptable: contractAnswer()
                .parameters.filter((slot) => slot.adaptable)
                .map((slot) => slot.name),
        });
        expect(childB.prompt).toContain("## Template contract");
        const childA = presentFind(dbosState.childInputs, (i) => i.stepId === "A");
        expect(childA.template).toBeUndefined();
    });

    it("hands the child the seed of a checkpoint written as a bare string, with no binding", async () => {
        // A run recovered across the change of the seed shape replays the string
        // the old step returned; the dispatch must still hand the child a prompt.
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: completeResults("A"),
        });
        dbosState.resultOnStep.set("compose-step-seed:A", "LEGACY SEED");

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);
        expect(result.status).toBe("completed");

        const childA = presentFind(dbosState.childInputs, (i) => i.stepId === "A");
        expect(childA.prompt).toBe("LEGACY SEED");
        expect(childA.template).toBeUndefined();
    });
});

// ── synthesisRowUpdate — the pure outcome→ledger-row projection ─────────
//
// The classified synthesis outcome is mapped onto the reserved `synthesis`
// row's terminal `updateStepExecution` input (run-synthesis-outcome spec). The
// body tests above exercise this indirectly through the fake pool; these assert
// the projection directly — the `buildChildInput` pattern for the pure
// exported projections.

describe("synthesisRowUpdate", () => {
    it("maps produced → completed with the duration and no reason columns", () => {
        expect(synthesisRowUpdate({ status: "produced", reason: null }, 1234)).toEqual({ status: "completed", durationMs: 1234 });
    });

    it("maps skipped_no_summaries → skipped", () => {
        expect(synthesisRowUpdate({ status: "skipped_no_summaries", reason: null }, 7)).toEqual({ status: "skipped", durationMs: 7 });
    });

    it("maps skipped_blocker → blocked, carrying the reason in blocked_reason (not error)", () => {
        expect(synthesisRowUpdate({ status: "skipped_blocker", reason: "summaries empty" }, 7)).toEqual({
            status: "blocked",
            durationMs: 7,
            blockedReason: "summaries empty",
        });
    });

    it("maps failed → failed, carrying the reason in error (not blocked_reason)", () => {
        expect(synthesisRowUpdate({ status: "failed", reason: "synth boom" }, 7)).toEqual({ status: "failed", durationMs: 7, error: "synth boom" });
    });
});

// ── Run-observation seam ─────────────────────────────────────────────

describe("executeAnalysis run observation", () => {
    it("a run behaves identically with and without an observer, and the two seams are independent", async () => {
        const provOnly: RunProvenanceEvent[] = [];
        const obsOnly: RunObservation[] = [];

        const withProv = makeDeps({
            pool: makeFakePool(),
            childResults: completeResults("A"),
            emitRunEvent: (e) => provOnly.push(e),
        });
        const provResult = await runExecuteAnalysisBody(input([{ id: "A" }]), withProv.deps);

        const withObs = makeDeps({
            pool: makeFakePool(),
            childResults: completeResults("A"),
            observeRun: (o) => obsOnly.push(o),
        });
        const obsResult = await runExecuteAnalysisBody(input([{ id: "A" }]), withObs.deps);

        const neither = makeDeps({
            pool: makeFakePool(),
            childResults: completeResults("A"),
        });
        const bareResult = await runExecuteAnalysisBody(input([{ id: "A" }]), neither.deps);

        // Same run outcome in all three configurations — observation alters nothing.
        for (const r of [provResult, obsResult, bareResult]) {
            expect(r.status).toBe("completed");
            expect([...r.completedSteps]).toEqual(["A"]);
        }
        // Supplying one seam never invokes the other.
        expect(provOnly.length).toBeGreaterThan(0);
        expect(obsOnly.length).toBeGreaterThan(0);
    });

    it("every snapshot lists every plan step, including ones not yet dispatched", async () => {
        const seen: RunObservation[] = [];
        // B depends on A, so B is still pending while A runs — it must appear anyway.
        const { deps } = makeDeps({
            pool: makeFakePool(),
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
            ]),
            observeRun: (o) => seen.push(o),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);

        expect(seen.length).toBeGreaterThan(0);
        for (const snapshot of seen) {
            expect(snapshot.steps.map((s) => s.id).sort()).toEqual(["A", "B"]);
            // Names and agents ride every snapshot, not only the terminal one.
            expect(presentFind(snapshot.steps, (s) => s.id === "B").name).toBe("step B");
            expect(presentFind(snapshot.steps, (s) => s.id === "B").agent).toBe("agent-x");
        }
        // The opening snapshot precedes any dispatch: nothing has run yet.
        expect(presentAt(seen, 0).steps.every((s) => s.status === "pending")).toBe(true);
        // The last snapshot carries the derived terminal status, not `running`.
        expect(presentAt(seen, seen.length - 1).status).toBe("completed");
    });

    it("a throwing observer is swallowed and the run still reaches its terminal status", async () => {
        let calls = 0;
        const { deps } = makeDeps({
            pool: makeFakePool(),
            childResults: completeResults("A"),
            observeRun: () => {
                calls += 1;
                throw new Error("host observer is broken");
            },
        });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        expect(result.status).toBe("completed");
        expect([...result.completedSteps]).toEqual(["A"]);
        // It kept being called after throwing — one bad invocation does not disable the seam.
        expect(calls).toBeGreaterThan(1);
    });

    it("re-delivering the snapshot sequence lands a latest-wins consumer in the same state", async () => {
        const seen: RunObservation[] = [];
        const { deps } = makeDeps({
            pool: makeFakePool(),
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }],
            ]),
            observeRun: (o) => seen.push(o),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

        // The idempotency claim the snapshot shape buys: a consumer that keeps only the newest
        // snapshot reaches the same state whether the sequence arrives once or twice, with no
        // dedupe of its own. This is what makes DBOS recovery's re-firing harmless for rendering.
        const fold = (sequence: readonly RunObservation[]): RunObservation | null => sequence.reduce<RunObservation | null>((_, next) => next, null);
        const once = fold(seen);
        const twice = fold([...seen, ...seen]);
        if (once === null) throw new Error("the folded observation is absent");
        expect(twice).toEqual(once);
    });
});

// ── Run and step outcome metrics at the terminal step ────────────────

describe("run and step outcome metrics", () => {
    /** The answer of the end of the open steps: the steps that it ended. */
    const endedRow = (stepId: string, status: string): Record<string, unknown> => ({ step_id: stepId, agent_id: "agent-x", status });
    const OPEN_STEPS = "WITH open AS";

    /** Matches the `updateRunStatus` write only, not the synthesis-outcome write of the same table. */
    const RUN_STATUS_WRITE = "UPDATE cortex_runs SET status = $1";

    it("persist-final-status counts the run once, and only the steps whose rows its transaction ended", async () => {
        const capture = captureMetrics();
        try {
            // A completed and wrote its row, thus its child counted it. B failed and C was canceled before either
            // child reached its last write. D never started.
            const pool = makeFakePool({
                [OPEN_STEPS]: (call) => (call === 0 ? [endedRow("B", "failed"), endedRow("C", "canceled"), endedRow("D", "skipped")] : []),
                [RUN_STATUS_WRITE]: [{}],
            });
            const { deps } = makeDeps({
                pool,
                childResults: new Map<string, SandboxStepResult | Error>([
                    ["A", { status: "complete", durationMs: 5, finishReason: "stop", error: null }],
                    ["B", new Error("sandbox create failed")],
                    ["C", { status: "canceled", durationMs: 3, finishReason: null, error: null }],
                ]),
            });
            scriptRunAgent({ kind: "no-summaries" });

            const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D", depends_on: ["B"] }]), deps);

            expect(result.status).toBe("partial");
            expect(await capture.sums("cortex.run.completed")).toEqual([[{ status: "partial", workflow: "analysis" }, 1]]);
            expect(await capture.sums("cortex.step.completed")).toEqual([
                [{ status: "failed", agent_id: "agent-x" }, 1],
                [{ status: "canceled", agent_id: "agent-x" }, 1],
            ]);
            // A step that lost its last write has no duration of its body: counted, not timed.
            expect(await capture.histograms("cortex.step.duration")).toEqual([]);
        } finally {
            await capture.dispose();
        }
    });

    it("counts the steps that end after a failed status write, one time", async () => {
        const capture = captureMetrics();
        try {
            const pool = makeFakePool({
                [OPEN_STEPS]: (call) => (call === 0 ? [endedRow("A", "failed")] : []),
                [RUN_STATUS_WRITE]: REFUSED,
            });
            const { deps } = makeDeps({ pool, childResults: new Map<string, SandboxStepResult | Error>([["A", new Error("sandbox create failed")]]) });

            const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

            expect(result.status).toBe("failed");
            expect(await capture.sums("cortex.step.completed")).toEqual([[{ status: "failed", agent_id: "agent-x" }, 1]]);
        } finally {
            await capture.dispose();
        }
    });

    it("persist-final-status records no outcome metric when the status write changes no row", async () => {
        const capture = captureMetrics();
        try {
            // The canceler already wrote `canceled`, thus the status write matches no `running` row, and the end of the
            // open steps finds none (the default answer of the fake pool is zero rows).
            const pool = makeFakePool();
            const { deps } = makeDeps({
                pool,
                childResults: new Map<string, SandboxStepResult | Error>([
                    ["A", { status: "complete", durationMs: 5, finishReason: "stop", error: null }],
                    ["B", new Error("sandbox create failed")],
                ]),
            });
            scriptRunAgent({ kind: "no-summaries" });

            const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

            expect(result.status).toBe("partial");
            expect(pool.queries.some((q) => collapseWhitespace(q.text).startsWith(RUN_STATUS_WRITE))).toBe(true);
            expect(await capture.sums("cortex.run.completed")).toEqual([]);
            expect(await capture.sums("cortex.step.completed")).toEqual([]);
        } finally {
            await capture.dispose();
        }
    });
});

/** A synthesis of the step A that the checks of `submit_synthesis` accept. It cites no PMID, thus it needs no lookup. */
function synthesisOfStepA(): SynthesisDraft {
    return {
        findings: [
            {
                stepId: "A",
                title: "Upregulation of FOXP3",
                description: "FOXP3 is upregulated.",
                verdict: "supported",
                confidence: "high",
                confirmation: "FDR=0.001 in DE table",
                references: [],
                files: ["runs/run-test/A/de.tsv"],
                deliverables: ["runs/run-test/A/volcano.png"],
            },
        ],
        limitations: ["Single cohort."],
    };
}

/** A memory that keeps the arguments of each write. */
function memorySpy(): { readonly memory: MemoryPort; readonly writeCalls: unknown[] } {
    const writeCalls: unknown[] = [];
    return {
        writeCalls,
        memory: {
            readTurn: () => okAsync({ records: [], cursor: 0 }),
            write: (args) => {
                writeCalls.push(args);
                return okAsync({ accepted: true, entryIds: ["M1"] });
            },
            recall: () => okAsync({ kind: "analysis", hits: [] }),
            readView: () => {
                throw new Error("readView unused in fold test");
            },
        },
    };
}

describe("the synthesis part of a run", () => {
    it("writes data-run-synthesis flat from the synthesis.json of the run agent, and the part passes RunSynthesisPartSchema", async () => {
        const base = await mkdtemp(join(tmpdir(), "cortex-synthesis-stream-"));
        try {
            const synthesis = { runId: "run-test", ...synthesisOfStepA() };
            await persistSynthesis({ workspaceRoot: join(base, "a1"), runId: "run-test", synthesis });
            const { deps } = makeDeps({ pool: makeFakePool(), childResults: completeResults("A") });
            scriptRunAgent({ kind: "produced" });
            dbosState.resultOnStep.delete("run-agent.read-synthesis");

            const result = await runExecuteAnalysisBody(input([{ id: "A" }]), { ...deps, readAccess: readAccessOver(join(base, "a1")) });

            expect(result.status).toBe("completed");
            const part = dbosState.emittedParts.find((p) => p.type === "data-run-synthesis");
            expect(part).not.toHaveProperty("data");
            expect(part).toMatchObject({ id: "synthesis-run-test", runId: "run-test", limitations: synthesis.limitations });
            expect(RunSynthesisPartSchema.safeParse(part).success).toBe(true);
        } finally {
            await rm(base, { recursive: true, force: true });
        }
    });

    it("folds an ad hoc run synthesis automatically into memory via deps.memory.write", async () => {
        const base = await mkdtemp(join(tmpdir(), "cortex-adhoc-fold-"));
        try {
            const synthesis = { runId: "run-test", ...synthesisOfStepA() };
            await persistSynthesis({ workspaceRoot: join(base, "a1"), runId: "run-test", synthesis });
            const { memory, writeCalls } = memorySpy();
            const { deps } = makeDeps({ pool: makeFakePool(), childResults: completeResults("A") });
            scriptRunAgent({ kind: "produced" });
            dbosState.resultOnStep.delete("run-agent.read-synthesis");

            const result = await runExecuteAnalysisBody(input([{ id: "A" }]), {
                ...deps,
                memory,
                readAccess: readAccessOver(join(base, "a1")),
            });

            expect(result.status).toBe("completed");
            expect(writeCalls).toHaveLength(1);
            expect(writeCalls[0]).toMatchObject({
                scope: { kind: "analysis", analysisId: "a1" },
                draft: { kind: "run-ended", runId: "run-test", synthesis },
                callKey: "run-fold:run-test",
            });
        } finally {
            await rm(base, { recursive: true, force: true });
        }
    });

    /** Run A over a storage that holds the synthesis, and whose first `failures` listings fail. */
    async function runOverStorage(failures: number) {
        const synthesis = { runId: "run-test", ...synthesisOfStepA() };
        const { host } = memoryHost({ "runs/run-test/synthesis.json": JSON.stringify(synthesis) });
        let listings = 0;
        const list: HostFiles["list"] = (...args) =>
            ++listings <= failures ? errAsync({ type: "fetch_failed", op: "storage.list", cause: new Error("the storage is down") }) : host.list(...args);
        const readAccess = createReadAccess({ files: { ...host, list }, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) });
        const { memory, writeCalls } = memorySpy();
        const logger = createCapturingLogger();
        const { deps } = makeDeps({ pool: makeFakePool(), childResults: completeResults("A") });
        scriptRunAgent({ kind: "produced" });
        dbosState.resultOnStep.delete("run-agent.read-synthesis");
        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), { ...deps, memory, logger, readAccess });
        return { result, writeCalls, logger, parts: dbosState.emittedParts.filter((part) => part.type === "data-run-synthesis") };
    }

    it("reads the synthesis again after a failed read", async () => {
        const { result, writeCalls, parts } = await runOverStorage(1);

        expect(result.status).toBe("completed");
        expect(parts).toHaveLength(1);
        expect(writeCalls).toHaveLength(1);
    });

    it("completes the run when each read of the synthesis fails, and logs the cause", async () => {
        const { result, writeCalls, logger, parts } = await runOverStorage(Number.POSITIVE_INFINITY);

        expect(result.status).toBe("completed");
        expect(parts).toEqual([]);
        expect(writeCalls).toEqual([]);
        const failed = logger.records.filter(({ msg }) => msg.includes("the read of the synthesis of the run failed"));
        expect(failed.map(({ level, fields }) => [level, fields.runId])).toEqual([["warn", "run-test"]]);
    });

    it("completes the run with a warning and no fold when the synthesis does not read", async () => {
        const { memory, writeCalls } = memorySpy();
        const logger = createCapturingLogger();
        const { deps } = makeDeps({ pool: makeFakePool(), childResults: completeResults("A") });
        scriptRunAgent({ kind: "produced" });
        dbosState.resultOnStep.delete("run-agent.read-synthesis");

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), { ...deps, memory, logger });

        expect(result.status).toBe("completed");
        expect(dbosState.emittedParts.filter((part) => part.type === "data-run-synthesis")).toEqual([]);
        expect(writeCalls).toEqual([]);
        expect(
            logger.records.filter(({ msg }) => msg.includes("the synthesis of the run did not read")).map(({ level, fields }) => [level, fields.runId]),
        ).toEqual([["warn", "run-test"]]);
    });
});

// ── The start of each step and the synthesis in the DAG ──────────────

describe("executeAnalysis DAG detail", () => {
    const startOf = (steps: number): string => new Date(FAKE_CLOCK_BASE_MS + steps * FAKE_CLOCK_STEP_MS).toISOString();

    /** The `steps` of each dag-state part, in write order, after the part passed the wire schema. */
    function dagSteps(parts: ReadonlyArray<Record<string, unknown>>) {
        return parts
            .filter((p) => p.type === "data-dag-state")
            .map((part) => {
                expect(ChatPartSchema.safeParse(part).success).toBe(true);
                return DagStateSchema.parse(part).steps;
            });
    }

    /** The terminal write of the synthesis row. Its values start with `status` and `duration_ms`. */
    const synthesisStepUpdates = (pool: FakePool): Array<{ text: string; values?: readonly unknown[] }> =>
        pool.queries.filter((q) => STEP_STATUS_WRITE_PARAM.test(q.text) && (q.values ?? []).includes("synthesis"));

    const entryOf = (snapshot: ReturnType<typeof dagSteps>[number], id: string) => presentFind(snapshot, (step) => step.id === id, `the entry ${id}`);

    it("gives a dispatched step its start in each later snapshot, and a step that waits none", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({ pool, childResults: completeResults("A", "B") });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }], false), deps);

        const snapshots = dagSteps(dbosState.emittedParts);
        // Clock reads: the run start, then the dispatch of A, then the dispatch of B after A settles.
        const [afterDispatchA, afterA, afterDispatchB, afterB] = snapshots;
        expect(entryOf(presentAt(snapshots, 0), "A").startedAt).toBe(startOf(1));
        expect(entryOf(afterDispatchA ?? [], "B")).not.toHaveProperty("startedAt");
        expect(entryOf(afterA ?? [], "A")).toMatchObject({ status: "completed", startedAt: startOf(1) });
        expect(entryOf(afterA ?? [], "B")).not.toHaveProperty("startedAt");
        expect(entryOf(afterDispatchB ?? [], "B")).toMatchObject({ status: "running", startedAt: startOf(2) });
        expect(entryOf(afterB ?? [], "A").startedAt).toBe(startOf(1));
        expect(entryOf(afterB ?? [], "B")).toMatchObject({ status: "completed", startedAt: startOf(2) });
    });

    it("keeps the start of a step that fails", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }]]),
        });

        await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        const last = presentAt(dagSteps(dbosState.emittedParts), 1);
        expect(entryOf(last, "A")).toMatchObject({ status: "failed", error: "boom", startedAt: startOf(1) });
    });

    it("follows the synthesis in the entry: pending, running with its start, and completed with its duration", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({ pool, childResults: completeResults("A", "B") });
        scriptRunAgent({ kind: "produced" });

        await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);

        const snapshots = dagSteps(dbosState.emittedParts);
        const entries = snapshots.map((snapshot) => entryOf(snapshot, "synthesis"));
        expect(entries.map((entry) => entry.status)).toEqual(["pending", "pending", "pending", "pending", "running", "completed"]);
        expect(presentAt(snapshots, 0).map((step) => step.id)).toEqual(["A", "B", "synthesis"]);
        expect(presentAt(entries, 0)).toEqual({
            id: "synthesis",
            name: "Synthesis",
            agent: "runner",
            status: "pending",
            level: 2,
            dependsOn: ["A", "B"],
        });
        const [, , , , running, completed] = entries;
        const updates = synthesisStepUpdates(pool);
        const [, durationMs] = presentAt(updates, 0).values ?? [];
        expect(running?.startedAt).toEqual(expect.any(String));
        expect(running).not.toHaveProperty("durationMs");
        expect(completed).toMatchObject({ startedAt: running?.startedAt, durationMs });
        expect(durationMs).toBe(FAKE_CLOCK_STEP_MS);
    });

    it("ends the synthesis entry as skipped for a blocker and as failed with its error for a failure", async () => {
        const blocked = makeFakePool();
        const { deps: blockedDeps } = makeDeps({ pool: blocked, childResults: completeResults("A") });
        scriptRunAgent({ kind: "blocker", reason: "no lookup answers" });
        await runExecuteAnalysisBody(input([{ id: "A" }]), blockedDeps);
        const blockedLast = dagSteps(dbosState.emittedParts).at(-1) ?? [];
        expect(entryOf(blockedLast, "synthesis").status).toBe("skipped");
        expect(typeof entryOf(blockedLast, "synthesis").durationMs).toBe("number");
        expect(entryOf(blockedLast, "synthesis")).not.toHaveProperty("error");

        dbosState.emittedParts.length = 0;
        const failing = makeFakePool();
        const { deps: failingDeps } = makeDeps({ pool: failing, childResults: completeResults("A") });
        scriptRunAgent({ kind: "failed", reason: "synth boom" });
        await runExecuteAnalysisBody(input([{ id: "A" }]), failingDeps);
        const failedLast = dagSteps(dbosState.emittedParts).at(-1) ?? [];
        expect(entryOf(failedLast, "synthesis")).toMatchObject({ status: "failed", error: "synth boom" });
        expect(typeof entryOf(failedLast, "synthesis").durationMs).toBe("number");
    });

    it("ends the synthesis entry as skipped when no step completed", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }]]),
        });

        scriptRunAgent({ kind: "no-summaries" });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        const snapshots = dagSteps(dbosState.emittedParts);
        const last = presentAt(snapshots, snapshots.length - 1);
        expect(entryOf(last, "synthesis")).toEqual({
            id: "synthesis",
            name: "Synthesis",
            agent: "runner",
            status: "skipped",
            level: 1,
            dependsOn: ["A"],
        });
        expect(entryOf(presentAt(snapshots, snapshots.length - 2), "synthesis").status).toBe("pending");
    });

    it("gives a run with synthesis disabled no synthesis entry", async () => {
        const pool = makeFakePool();
        const { deps } = makeDeps({ pool, childResults: completeResults("A") });

        await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        for (const snapshot of dagSteps(dbosState.emittedParts)) expect(snapshot.map((step) => step.id)).toEqual(["A"]);
    });

    describe("a run that started before the run agent", () => {
        it("fails with the reason before a step starts, and the run ends", async () => {
            await runInWorkflow();
            dbosState.runAgentPatched = false;
            const { deps, record } = makeDeps({ pool: makeFakePool(), childResults: completeResults("A") });

            await expect(runExecuteAnalysisBody(input([{ id: "A" }]), deps)).rejects.toThrow("The run started before the run agent");

            expect(dbosState.childInputs).toEqual([]);
            expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "error" } }]);
            expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-failed" }]);
        });
    });

    describe("a run that started before the patch", () => {
        it("writes the old snapshots, with no start and no synthesis entry", async () => {
            dbosState.patched = false;
            const pool = makeFakePool();
            const { deps } = makeDeps({ pool, childResults: completeResults("A", "B") });
            scriptRunAgent({ kind: "produced" });

            await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);

            const snapshots = dagSteps(dbosState.emittedParts);
            expect(snapshots).toHaveLength(4);
            for (const snapshot of snapshots) {
                expect(snapshot.map((step) => step.id)).toEqual(["A", "B"]);
                for (const step of snapshot) expect(step).not.toHaveProperty("startedAt");
            }
        });

        it("consumes the recorded operations only, and the patch adds exactly the operations of the design", async () => {
            const operations = async (patched: boolean): Promise<string[]> => {
                dbosState.patched = patched;
                dbosState.ops = [];
                dbosState.emittedParts.length = 0;
                dbosState.nowMs = FAKE_CLOCK_BASE_MS;
                const pool = makeFakePool();
                const { deps } = makeDeps({ pool, childResults: completeResults("A", "B") });
                scriptRunAgent({ kind: "produced" });
                await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B", depends_on: ["A"] }]), deps);
                return dbosState.ops;
            };

            const replayed = await operations(false);
            const fresh = await operations(true);

            // The recorded sequence of the run: the seed, the clock, the run start, then the dispatch loop.
            expect(replayed.slice(0, 15)).toEqual([
                "step:init-run-filesystem",
                "step:open-running-charge",
                "step:seed-step-executions",
                "now",
                "write:data-run-started",
                "step:run-agent.thread",
                "step:compose-step-seed:A",
                "step:run-agent.step-instance:A",
                "start:A",
                "write:data-dag-state",
                "waitFirst",
                "write:data-dag-state",
                "step:compose-step-seed:B",
                "step:run-agent.step-instance:B",
                "start:B",
            ]);
            // The patched run adds one clock read for each dispatch and the start and the end snapshot of the synthesis, and nothing else.
            const added: string[] = [];
            let matched = 0;
            for (const op of fresh) {
                if (op === replayed[matched]) matched += 1;
                else added.push(op);
            }
            expect(matched).toBe(replayed.length);
            expect(added).toEqual(["now", "now", "write:data-dag-state", "write:data-dag-state"]);
        });
    });
});

// ── A synthesis failure and the run status ───────────────────────────

describe("a failure of the run agent and the run status", () => {
    const runStatusWritten = (pool: FakePool): unknown[] => pool.queries.filter((q) => RUNS_STATUS_WRITE.test(q.text)).map((q) => q.values?.[0]);
    const runErrorWritten = (pool: FakePool): unknown[] => pool.queries.filter((q) => RUNS_STATUS_WRITE.test(q.text)).map((q) => q.values?.[2]);
    const synthesisOutcomeWritten = (pool: FakePool): unknown[] =>
        pool.queries.filter((q) => SYNTHESIS_STATUS_WRITE.test(q.text)).map((q) => q.values?.slice(0, 2));
    const completedPart = () =>
        z.looseObject({ type: z.literal("data-run-completed"), status: z.string(), note: z.string() }).parse(terminalOf(dbosState.emittedParts));

    it("keeps a completed run completed when only the synthesis failed, and closes the run as completed", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const observations: RunObservation[] = [];
        const { deps, record } = makeDeps({ pool, observeRun: (o) => observations.push(o), childResults: completeResults("A", "B") });
        scriptRunAgent({ kind: "failed", reason: "synth boom" });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

        expect(result.status).toBe("completed");
        expect(runStatusWritten(pool)).toEqual(["completed"]);
        expect(runErrorWritten(pool)).toEqual([null]);
        expect(synthesisOutcomeWritten(pool)).toEqual([["failed", "synth boom"]]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        const part = completedPart();
        expect(part.status).toBe("completed");
        expect(part.note).toBe(SYNTHESIS_FAILED_NOTE);
        expect(observations.at(-1)?.status).toBe("completed");
        expect(isRetryableRunStatus(result.status)).toBe(false);
    });

    it("keeps a partial run partial when the synthesis failed, and the run stays retryable", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const observations: RunObservation[] = [];
        const { deps, record } = makeDeps({
            pool,
            observeRun: (o) => observations.push(o),
            childResults: new Map<string, SandboxStepResult | Error>([
                ["A", { status: "complete", durationMs: 1, finishReason: "stop", error: null }],
                ["B", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }],
            ]),
        });
        scriptRunAgent({ kind: "failed", reason: "synth boom" });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }, { id: "B" }]), deps);

        expect(result.status).toBe("partial");
        expect(runStatusWritten(pool)).toEqual(["partial"]);
        expect(synthesisOutcomeWritten(pool)).toEqual([["failed", "synth boom"]]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "ok" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-completed" }]);
        const part = completedPart();
        expect(part.note).toBe(`1 of 2 steps completed; results are partial. ${SYNTHESIS_FAILED_NOTE}`);
        expect(observations.at(-1)?.status).toBe("partial");
        expect(isRetryableRunStatus(result.status)).toBe(true);
    });

    it("records a synthesis failure whose reason holds a NUL character without it", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const { deps } = makeDeps({ pool, childResults: completeResults("A") });
        scriptRunAgent({ kind: "failed", reason: "synth\u0000 boom" });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        expect(synthesisOutcomeWritten(pool)).toEqual([["failed", "synth boom"]]);
    });

    it("gives a run with no synthesis whose run agent failed after the steps a note that names no synthesis", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const { deps } = makeDeps({ pool, childResults: completeResults("A") });
        scriptRunAgent({ kind: "failed", reason: "report boom" });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }], false), deps);

        expect(result.status).toBe("completed");
        expect(synthesisOutcomeWritten(pool)).toEqual([]);
        expect(completedPart().note).toBe("The run agent failed after the steps. The step results are available.");
    });

    it("gives the note of a failed synthesis no text of the provider error", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const { deps } = makeDeps({ pool, childResults: completeResults("A") });
        scriptRunAgent({ kind: "failed", reason: "401 from https://model.test: invalid x-api-key sk-test-1234" });

        await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        const note = completedPart().note;
        expect(note).toBe(SYNTHESIS_FAILED_NOTE);
        expect(note).not.toContain("sk-test-1234");
    });

    it("fails the run when the run agent failed before the end of the steps, and throws", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const observations: RunObservation[] = [];
        const { deps, record } = makeDeps({ pool, observeRun: (o) => observations.push(o), childResults: completeResults("A") });
        scriptRunAgent({ kind: "failed", reason: "agent boom", beforeStepsEnded: true });

        await expect(runExecuteAnalysisBody(input([{ id: "A" }]), deps)).rejects.toThrow("agent boom");

        expect(runStatusWritten(pool)).toEqual(["failed"]);
        expect(runErrorWritten(pool)).toEqual(["run-agent-failed: agent boom"]);
        expect(synthesisOutcomeWritten(pool)).toEqual([["failed", "agent boom"]]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "error" } }]);
        expect(record.mandateRevokeCalls).toEqual([{ reason: "workflow-failed" }]);
        expect(terminalOf(dbosState.emittedParts)).toMatchObject({ type: "data-run-failed", error: "run-agent-failed: agent boom" });
        expect(observations.at(-1)?.status).toBe("failed");
    });

    it("keeps a compute failure failed and retryable", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const { deps, record } = makeDeps({
            pool,
            childResults: new Map<string, SandboxStepResult | Error>([["A", { status: "failed", durationMs: 1, finishReason: null, error: "boom" }]]),
        });
        scriptRunAgent({ kind: "no-summaries" });

        const result = await runExecuteAnalysisBody(input([{ id: "A" }]), deps);

        expect(result.status).toBe("failed");
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "error" } }]);
        expect(isRetryableRunStatus(result.status)).toBe(true);
    });

    it("keeps the earlier rule for a run that recorded the end of its steps before the change: a synthesis failure fails the run", async () => {
        const pool = makeFakePool(WON_STATUS_WRITE);
        const { deps, record } = makeDeps({ pool, childResults: completeResults("A") });
        scriptRunAgent({ kind: "failed", reason: "synth boom" });
        dbosState.resultOnStep.set("run-agent.steps-ended", { summaries: true });

        await expect(runExecuteAnalysisBody(input([{ id: "A" }]), deps)).rejects.toThrow("synth boom");

        expect(runStatusWritten(pool)).toEqual(["failed"]);
        expect(record.chargeCloseCalls).toEqual([{ outcome: { kind: "error" } }]);
    });
});
