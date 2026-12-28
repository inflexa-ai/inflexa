/**
 * The pause of durable work (work-pause spec), with the loop inside a DBOS workflow.
 *
 * The workflow runs the loop over a scripted model, with the pause of a run. A failed request with a cause of a
 * pause writes the row and the part of the pause, and the workflow waits in its body. A resume through the host
 * surface ends the wait, and the loop sends the request again. The tests read the row, the parts, and the requests
 * that the model got.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, ok, okAsync } from "neverthrow";
import type { Pool, QueryConfig, QueryResultRow } from "pg";
import { z } from "zod";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { createCapturingLogger, type CapturingLogger } from "../../../../__tests__/setup/logger.js";
import { captureMetrics } from "../../../../__tests__/setup/metrics.js";
import { createLocalRunAuthorizer } from "../../../../auth/local-run-authorizer.js";
import { createWork } from "../../../../app/work.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { forSubAgent, type RunSession } from "../../../../auth/types.js";
import type { PauseWaiter, PausePart } from "../../../../contracts/chat-parts.js";
import { AccessRefused, CredentialRefused, HostOutage } from "../../../../catalog/sign-in.js";
import type { RunAuthorizer } from "../../../../execution/run-authorizer.js";
import type { GateFailure } from "../../../../lib/hooks.js";
import { presentFirst } from "../../../../lib/present.js";
import { NOT_RUN_TOOL_RESULT, STOPPED_TOOL_RESULT } from "../../../../memory/tool-call-integrity.js";
import { CONTINUE_REQUEST, finalText, runLoop } from "../../../../loop/run-loop.js";
import { registerSubAgent } from "../../../../loop/sub-agent.js";
import { makeSession } from "../../../../providers/__fixtures__/session.js";
import type { ResolveRequestHeaders } from "../../../../providers/request-headers.js";
import type { Connectable } from "../../../../lib/db-result.js";
import type { Querier } from "../../../../state/db.js";
import { queryPausesOfWork, readRunCredentialState, type PauseRecord } from "../../../../state/paused-work.js";
import { insertRun } from "../../../../state/runs.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../../../testing.js";
import { createCallLock } from "../../../../loop/call-lock.js";
import { defineTool, withToolCallRecord } from "../../../../tools/define-tool.js";
import { createReadFileTool } from "../../../../tools/workspace/read-file.js";
import { memoryHost } from "../../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../../workspace/filesystem.js";
import type { HostFiles } from "../../../../workspace/host-files.js";
import { EMPTY_PROJECT_VIEW } from "../../../../workspace/project-view.js";
import { workPause } from "../../../pause.js";

/** The deps of a work surface in this file: a local run authorizer, and the stops that a test does not reach. */
const WORK_DEPS = {
    runAuthorizer: createLocalRunAuthorizer(),
    stopTurn: () => Promise.reject(new Error("no turn stops in this file")),
    runCanceler: { cancel: () => Promise.reject(new Error("no run stops in this file")) },
    stopProfile: () => Promise.reject(new Error("no profile stops in this file")),
};

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

const ANALYSIS_ID = "a-pause";

const WAITER: PauseWaiter = { kind: "step", stepId: "s1" };

const failure = (statusCode: number): { readonly fail: Error } => ({ fail: Object.assign(new Error(`HTTP ${statusCode}`), { statusCode }) });

let toolRuns = 0;
const echo = defineTool({
    id: "echo",
    description: "Echo the text.",
    inputSchema: z.object({ text: z.string() }),
    view: "none",
    describeCall: "none",
    execute: (input) => {
        toolRuns += 1;
        return Promise.resolve(ok({ echoed: input.text }));
    },
});

/** The failures that the next calls of `lookup` throw, in order. */
let lookupFailures: Error[] = [];
/** The call that `lookup` waits for before it answers. */
let besideLookup = Promise.withResolvers<undefined>();
/** Hold `lookup` until the call beside it runs its body. */
const holdLookup = (): void => {
    besideLookup = Promise.withResolvers<undefined>();
};
besideLookup.resolve(undefined);
const lookup = defineTool({
    id: "lookup",
    description: "Look a value up with a credential of the host.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: async () => {
        await besideLookup.promise;
        const failed = lookupFailures.shift();
        if (failed !== undefined) throw failed;
        return ok({ found: true });
    },
});

/** The records that `mark` got from the loop, and the count of its runs. */
let marks: string[] = [];
let markRuns = 0;
const mark = defineTool({
    id: "mark",
    description: "Leave a mark.",
    inputSchema: z.object({ name: z.string() }),
    view: "none",
    describeCall: "none",
    foldCallRecord: (record: { readonly name: string }) => {
        marks.push(record.name);
    },
    execute: ({ name }) => {
        markRuns += 1;
        return Promise.resolve(ok(withToolCallRecord({ marked: name }, { name })));
    },
});

/** Resolves when the loop cuts the reply of the call. */
const cutOf = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
    });

/** A call that always ends after the cut of its reply, with its work done. */
const lateMark = defineTool({
    id: "late_mark",
    description: "Leave a mark after the cut.",
    inputSchema: z.object({ name: z.string() }),
    concurrent: true,
    view: "none",
    describeCall: "none",
    foldCallRecord: (record: { readonly name: string }) => {
        marks.push(record.name);
    },
    execute: async ({ name }, ctx) => {
        markRuns += 1;
        besideLookup.resolve(undefined);
        await cutOf(ctx.signal);
        await sleep(100);
        return ok(withToolCallRecord({ marked: name }, { name }));
    },
});

/** A call that the cut of its reply stops. */
const stoppedByTheCut = defineTool({
    id: "stopped_by_the_cut",
    description: "Work until the cut.",
    inputSchema: z.object({}),
    concurrent: true,
    view: "none",
    describeCall: "none",
    execute: async (_input, ctx) => {
        besideLookup.resolve(undefined);
        await cutOf(ctx.signal);
        throw ctx.signal.reason;
    },
});

/** Resolves when a call of `ends_at_the_signal` or `ignores_the_signal` runs, or got the cut. */
let reached = Promise.withResolvers<undefined>();
/** Ends the calls of `ignores_the_signal`. */
let released = Promise.withResolvers<undefined>();

/** A call that completes at the abort of its signal, and that the next call waits for. */
const endsAtTheSignal = defineTool({
    id: "ends_at_the_signal",
    description: "Work until the signal.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: async (_input, ctx) => {
        reached.resolve(undefined);
        await cutOf(ctx.signal);
        return ok({ ended: true });
    },
});

const ignoresTheSignal = defineTool({
    id: "ignores_the_signal",
    description: "Work with no look at the signal.",
    inputSchema: z.object({}),
    concurrent: true,
    view: "none",
    describeCall: "none",
    execute: async (_input, ctx) => {
        besideLookup.resolve(undefined);
        await cutOf(ctx.signal);
        reached.resolve(undefined);
        await released.promise;
        return ok({ ended: true });
    },
});

/** The failures that the next file reads of the host meet, in order. */
let fileFailures: Error[] = [];
const { host: heldFiles } = memoryHost({ "notes.txt": "the notes of the project" });
const files: HostFiles = {
    ...heldFiles,
    read: (...args) => {
        const cause = fileFailures.shift();
        return cause === undefined ? heldFiles.read(...args) : errAsync({ type: "fetch_failed", op: "host.read", cause });
    },
};
const readFile = createReadFileTool(createWorkspaceFilesystem({ files, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }));

/** The values of one test: the script, the parts of the pause, and the timer. */
type Case = {
    readonly script: ReturnType<typeof scriptedModel>;
    readonly parts: PausePart[];
    readonly retryDelaysMs: readonly number[];
    readonly live: boolean;
    /** Stops the loop and the wait of the case. */
    readonly stop: AbortController;
    /** The run credential of the work, when the case pauses a run with one. */
    readonly run?: { readonly session: RunSession; readonly authorizer: RunAuthorizer };
    /** The launcher of the run, who alone resumes it. `null`: a run with no recorded person, which nobody resumes. */
    readonly userId: string | null;
    readonly logger: CapturingLogger;
};

const cases = new Map<string, Case>();
let pool: Pool;

const pausingLoop = DBOS.registerWorkflow(
    async (workId: string): Promise<{ reason: string; text: string }> => {
        const current = cases.get(workId);
        if (current === undefined) throw new Error(`no case for ${workId}`);
        const pause = workPause({
            pool,
            workId,
            workKind: "run",
            waiter: WAITER,
            analysisId: ANALYSIS_ID,
            userId: current.userId,
            emit: (part) => {
                current.parts.push(part);
                return Promise.resolve();
            },
            retryDelaysMs: current.retryDelaysMs,
            run: current.run,
            logger: current.logger,
        });
        const result = await runLoop(
            {
                id: "pause-agent",
                systemPrompt: "Test.",
                model: "scripted-model",
                tools: [echo, lookup, mark, lateMark, stoppedByTheCut, endsAtTheSignal, ignoresTheSignal, readFile],
                scriptTools: [lookup, mark],
                maxIterations: 5,
            },
            [{ role: "user", content: "go" }],
            makeSession({ agentId: "pause-agent", callPath: ["pause-agent"] }),
            {
                provider: current.script.provider,
                emit: () => undefined,
                signal: current.stop.signal,
                pause: pause.afterFailure,
                onText: current.live ? () => undefined : undefined,
            },
        );
        const last = result.messages.at(-1);
        return {
            reason: result.finish.reason,
            text: last?.role === "assistant" && typeof last.content !== "string" ? last.content.map((p) => (p.type === "text" ? p.text : "")).join("") : "",
        };
    },
    { name: "pause-loop" },
);

/** Waits for the renewal of a credential that no pause suspended. The first read of the wait fails. */
const renewalAfterFailedRead = DBOS.registerWorkflow(
    async (workId: string): Promise<boolean> => {
        let reads = 0;
        const failsOnce: Querier & Connectable = {
            connect: () => pool.connect(),
            query: <R extends QueryResultRow>(query: string | QueryConfig, values?: unknown[]) => {
                reads += 1;
                return reads === 1 ? Promise.reject(new Error("the database restarts")) : pool.query<R>(query, values);
            },
        };
        const pause = workPause({
            pool: failsOnce,
            workId,
            workKind: "run",
            waiter: WAITER,
            analysisId: ANALYSIS_ID,
            userId: null,
            emit: () => Promise.resolve(),
        });
        return await pause.waitOut(new CredentialRefused(), 0);
    },
    { name: "pause-renewal-after-failed-read" },
);

/** The current wait for an outage: its database, its stop, and its log. */
let outageWait: { readonly pool: Querier & Connectable; readonly stop: AbortSignal; readonly logger: CapturingLogger };

const waitOutOutage = DBOS.registerWorkflow(
    async (workId: string): Promise<boolean> => {
        const pause = workPause({
            pool: outageWait.pool,
            workId,
            workKind: "run",
            waiter: WAITER,
            analysisId: ANALYSIS_ID,
            userId: null,
            emit: () => Promise.resolve(),
            logger: outageWait.logger,
        });
        return await pause.waitOut(new HostOutage(), 0, outageWait.stop);
    },
    { name: "pause-wait-out-outage" },
);

/** The model of the sub-agent of the current test. */
let subAgentScript: ReturnType<typeof scriptedModel>;

const pausingSubAgent = registerSubAgent<{ readonly brief: string }, string>(
    "pause-sub-agent",
    async ({ payload, ctx, loop }) => {
        const { messages } = await runLoop(
            { id: "pause-sub-agent", systemPrompt: "Test.", model: "scripted-model", tools: [], maxIterations: 3 },
            [{ role: "user", content: payload.brief }],
            forSubAgent(ctx.session, "pause-sub-agent"),
            { ...loop, provider: subAgentScript.provider },
        );
        return finalText(messages);
    },
    ({ runSession, ...work }, waiter, emit) =>
        workPause({
            pool,
            ...work,
            waiter,
            emit,
            run: runSession === undefined ? undefined : { session: runSession, authorizer: createLocalRunAuthorizer() },
        }),
);

/** A workflow that calls the sub-agent under a run session, as a step of a run does. */
const runWithSubAgent = DBOS.registerWorkflow(
    async (runId: string): Promise<string> =>
        pausingSubAgent(
            { brief: "go" },
            {
                invocationId: "call-1",
                by: { model: "test-model" },
                session: runSessionOf(runId),
                signal: new AbortController().signal,
                callLock: createCallLock(),
                emit: () => undefined,
            },
        ),
    { name: "pause-run-with-sub-agent" },
);

let rig: DbosTestRig;

beforeAll(async () => {
    rig = await setupDbosForTests("work_pause");
    pool = rig.pool;
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
});

const session = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis" as const, analysisId: ANALYSIS_ID, projectId: "p1" },
    auth: makeLocalAuth(),
};

function start(
    script: readonly ScriptStep[],
    options: {
        readonly retryDelaysMs?: readonly number[];
        readonly live?: boolean;
        readonly authorizer?: RunAuthorizer;
        readonly userId?: string | null;
        readonly resolveRequestHeaders?: ResolveRequestHeaders;
    } = {},
): { workId: string; current: Case } {
    const workId = rig.nextWorkflowId("pause-");
    const run = options.authorizer === undefined ? undefined : { session: runSessionOf(workId), authorizer: options.authorizer };
    const current: Case = {
        script: scriptedModel(script, { resolveRequestHeaders: options.resolveRequestHeaders }),
        parts: [],
        retryDelaysMs: options.retryDelaysMs ?? [],
        live: options.live === true,
        stop: new AbortController(),
        run,
        userId: options.userId === undefined ? (run?.session.identity.user ?? session.identity.user) : options.userId,
        logger: createCapturingLogger(),
    };
    cases.set(workId, current);
    return { workId, current };
}

async function waitForPause(workId: string, state: "retrying" | "paused", timeoutMs = 15_000): Promise<PauseRecord> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const rows = (await queryPausesOfWork(pool, { analysisId: ANALYSIS_ID }, workId))._unsafeUnwrap();
        const row = rows.find((candidate) => candidate.state === state);
        if (row !== undefined) return row;
        if (Date.now() > deadline) throw new Error(`timed out: the ${state} pause of ${workId}`);
        await sleep(25);
    }
}

/** The tool results of the last request, by the id of the call. */
function lastResultsOf(current: Case): [string, unknown][] {
    const messages = current.script.calls.at(-1)?.prompt ?? [];
    return messages
        .flatMap((message) => (message.role === "tool" ? message.content : []))
        .flatMap((part) => (part.type === "tool-result" ? [[part.toolCallId, part.output] satisfies [string, unknown]] : []));
}

async function recordedPauses(runId: string): Promise<{ cause: string; paused_at: Date }[]> {
    const { rows } = await pool.query<{ cause: string; paused_at: Date }>("SELECT cause, paused_at FROM cortex_run_pauses WHERE run_id = $1", [runId]);
    return rows;
}

describe("the pause of a loop inside a workflow", () => {
    it("writes a null user on the row of a run that has no person, and nobody resumes it", async () => {
        const { workId } = start([failure(402), reply([text("done")])], { userId: null });
        await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        const row = await waitForPause(workId, "paused");
        expect(row.userId).toBeNull();

        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({
            kind: "refused",
            cause: "other_person",
            userId: null,
            reason: "only the person who started the work resumes it",
        });
        await DBOS.cancelWorkflow(workId);
    });

    it("writes the user of the run session on the row of a paused sub-agent of a run", async () => {
        subAgentScript = scriptedModel([failure(402), reply([text("late report")])]);
        const runId = rig.nextWorkflowId("pause-sub-agent-");
        const handle = await DBOS.startWorkflow(runWithSubAgent, { workflowID: runId })(runId);

        const row = await waitForPause(runId, "paused");
        expect(row).toMatchObject({
            workId: runId,
            workKind: "run",
            waiter: { kind: "sub-agent", agentId: "pause-sub-agent" },
            userId: "u-1",
        });

        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, runId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await handle.getResult()).toBe("late report");
    });

    it("waits on a suspend error, and a resume sends the same request again", async () => {
        toolRuns = 0;
        const { workId, current } = start([callTools(toolCall("c1", "echo", { text: "hi" })), failure(402), reply([text("done")])]);
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        const row = await waitForPause(workId, "paused");
        expect(row).toMatchObject({
            workflowId: workId,
            workKind: "run",
            waiter: WAITER,
            state: "paused",
            cause: { kind: "host", reason: "payment_required" },
            attempt: 0,
        });
        // The pause records its row before it suspends the credential and emits its part.
        await waitFor(() => current.parts.at(-1)?.state === "paused");
        expect(current.parts.at(-1)).toMatchObject({
            type: "data-pause",
            id: workId,
            workId,
            waiter: WAITER,
            state: "paused",
            cause: { kind: "host", reason: "payment_required" },
            pausedAt: row.pausedAt,
        });

        const resumed = await createWork({ pool, ...WORK_DEPS }).resume(session, workId);
        expect(resumed).toEqual({ kind: "resumed", workflows: 1 });

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "done" });
        expect(toolRuns).toBe(1);
        const calls = current.script.calls;
        expect(calls).toHaveLength(3);
        expect(calls[2]?.prompt).toEqual(calls[1]?.prompt);
        expect((await queryPausesOfWork(pool, { analysisId: ANALYSIS_ID }, workId))._unsafeUnwrap()).toEqual([]);
        const ended = current.parts.at(-1);
        expect(ended).toMatchObject({
            type: "data-pause",
            id: workId,
            workId,
            workKind: "run",
            waiter: WAITER,
            state: "running",
            cause: { kind: "host", reason: "payment_required" },
            pausedAt: row.pausedAt,
            end: "resume",
        });
        expect(Date.parse(ended?.endedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(row.pausedAt));
    });

    it("counts the body as paused in this process while it waits, and not after the resume", async () => {
        const capture = captureMetrics();
        const pausedRuns = async (): Promise<number> =>
            (await capture.sums("cortex.work.paused")).find(([attributes]) => attributes.work_kind === "run")?.[1] ?? 0;
        try {
            const before = await pausedRuns();
            const { workId } = start([failure(402), reply([text("done")])]);
            const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
            await waitForPause(workId, "paused");
            // The body counts the wait only after it records the row and emits the part.
            await waitFor(async () => (await pausedRuns()) - before === 1);
            const during = await pausedRuns();

            await createWork({ pool, ...WORK_DEPS }).resume(session, workId);
            await handle.getResult();
            const after = await pausedRuns();

            expect({ during: during - before, after: after - before }).toEqual({ during: 1, after: 0 });
        } finally {
            await capture.dispose();
        }
    });

    it("retries an outage on its timer, and keeps the last delay after the schedule ends", async () => {
        const { workId, current } = start([failure(503), failure(503), failure(503), reply([text("back")])], { retryDelaysMs: [300] });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "back" });
        expect(current.script.calls).toHaveLength(4);
        const waits = current.parts.filter((part) => part.state !== "running");
        expect(waits.map((part) => ({ state: part.state, attempt: part.attempt }))).toEqual([
            { state: "retrying", attempt: 0 },
            { state: "retrying", attempt: 1 },
            { state: "retrying", attempt: 2 },
        ]);
        expect(waits.every((part) => typeof part.retryAt === "string")).toBe(true);
    });

    it("retries an outage of the headers hook on its timer, while a refused credential of a person waits for that person", async () => {
        toolRuns = 0;
        /** A hook that gives `failure` at the request after the tool call, and passes each other request. */
        const failsOnce = (failure: GateFailure): ResolveRequestHeaders => {
            let calls = 0;
            return () => {
                calls += 1;
                return calls === 2 ? errAsync(failure) : okAsync({});
            };
        };
        const script = (): ScriptStep[] => [callTools(toolCall("c1", "echo", { text: "hi" })), reply([text("done")])];
        const outage = start(script(), {
            retryDelaysMs: [300],
            resolveRequestHeaders: failsOnce({ reason: "the billing service does not answer", suspend: false, transient: true }),
        });
        const refused = start(script(), {
            retryDelaysMs: [300],
            resolveRequestHeaders: failsOnce({ reason: "the passport is expired", suspend: false, credential: true }),
        });
        const outageRun = await DBOS.startWorkflow(pausingLoop, { workflowID: outage.workId })(outage.workId);
        const refusedRun = await DBOS.startWorkflow(pausingLoop, { workflowID: refused.workId })(refused.workId);

        expect(await outageRun.getResult()).toEqual({ reason: "stop", text: "done" });
        expect(outage.current.parts.map(({ state, cause, end }) => ({ state, cause, end }))).toEqual([
            { state: "retrying", cause: { kind: "host", reason: "service_unavailable" }, end: undefined },
            { state: "running", cause: { kind: "host", reason: "service_unavailable" }, end: "retry" },
        ]);
        // The refused attempt never reached the model, thus each request was billed one time.
        expect(outage.current.script.calls).toHaveLength(2);

        expect(await waitForPause(refused.workId, "paused")).toMatchObject({ cause: { kind: "credential" } });
        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, refused.workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await refusedRun.getResult()).toEqual({ reason: "stop", text: "done" });
        expect(toolRuns).toBe(2);
    });

    it("retries an outage of the host at a tool call, and runs no completed call again", async () => {
        toolRuns = 0;
        lookupFailures = [new HostOutage("the vault does not answer")];
        const { workId, current } = start(
            [
                callTools(toolCall("c1", "echo", { text: "hi" })),
                callTools(toolCall("c2", "lookup", {})),
                callTools(toolCall("c3", "lookup", {})),
                reply([text("found")]),
            ],
            { retryDelaysMs: [300], authorizer: createLocalRunAuthorizer() },
        );
        (await insertRun(pool, { runId: workId, analysisId: ANALYSIS_ID, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "found" });
        expect(current.parts.map(({ state, cause, end }) => ({ state, cause, end }))).toEqual([
            { state: "retrying", cause: { kind: "host", reason: "service_unavailable" }, end: undefined },
            { state: "running", cause: { kind: "host", reason: "service_unavailable" }, end: "retry" },
        ]);
        expect(toolRuns).toBe(1);
        const prompt = JSON.stringify(current.script.calls.at(-1)?.prompt);
        expect(await recordedPauses(workId)).toEqual([]);
        expect(prompt).not.toContain("the vault does not answer");
        expect(prompt).toContain("Not run: the turn ended before this call ran.");
    });

    it("pauses with the reason of the host when a tool call meets a refusal with the suspend flag, also after a crash", async () => {
        lookupFailures = [new AccessRefused("account_frozen", true)];
        const { workId, current } = start([callTools(toolCall("c1", "lookup", {})), reply([text("on")])]);
        const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = first.getResult().catch(() => undefined);
        const row = await waitForPause(workId, "paused");
        expect(row.cause).toEqual({ kind: "host", reason: "account_frozen" });

        await DBOS.cancelWorkflow(workId);
        await ended;
        const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);
        expect(await waitForPause(workId, "paused")).toEqual(row);
        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on" });
        expect(JSON.stringify(current.script.calls.at(-1)?.prompt)).not.toContain("the host refused the access");
    }, 30_000);

    it("fails the work when a tool call meets a refusal with no flag, and the model sees no result of the tool", async () => {
        lookupFailures = [new AccessRefused("the account is closed", false)];
        const { workId, current } = start([callTools(toolCall("c1", "lookup", {})), reply([text("never")])]);
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        await expect(handle.getResult()).rejects.toMatchObject({ name: "AccessRefused", reason: "the account is closed", suspend: false });
        expect(current.script.calls).toHaveLength(1);
        expect(current.parts).toEqual([]);
    });

    it("retries an outage of the host that a file read met, and the model gets no error of the tool", async () => {
        fileFailures = [new HostOutage("the file service restarts")];
        const readNotes = (id: string): ScriptStep => callTools(toolCall(id, "read_file", { path: "notes.txt" }));
        const { workId, current } = start([readNotes("c1"), readNotes("c2"), reply([text("read")])], { retryDelaysMs: [300] });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "read" });
        expect(current.parts.map(({ state, cause, end }) => ({ state, cause, end }))).toEqual([
            { state: "retrying", cause: { kind: "host", reason: "service_unavailable" }, end: undefined },
            { state: "running", cause: { kind: "host", reason: "service_unavailable" }, end: "retry" },
        ]);
        const prompt = JSON.stringify(current.script.calls.at(-1)?.prompt);
        expect(prompt).toContain("the notes of the project");
        expect(prompt).not.toContain("fetch_failed");
        expect(prompt).not.toContain("the file service restarts");
    });

    it("writes one error record for an outage that outlives its retries", async () => {
        const { workId, current } = start([failure(503), failure(503), failure(503), reply([text("back")])], { retryDelaysMs: [300] });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        await handle.getResult();

        const records = current.logger.records.filter((record) => record.level === "error");
        expect(records.map(({ fields }) => ({ code: fields.code, workId: fields.workId }))).toEqual([{ code: "work_outage", workId }]);
    });

    for (const { name, failed, state, cause } of [
        {
            name: "HostOutage",
            failed: () => new HostOutage(undefined, { code: "storage_unavailable" }),
            state: "retrying",
            cause: { kind: "host", reason: "storage_unavailable" },
        },
        { name: "CredentialRefused", failed: () => new CredentialRefused(), state: "paused", cause: { kind: "credential" } },
    ] as const) {
        it(`returns to the wait of a tool call that met ${name} after a crash`, async () => {
            lookupFailures = [failed()];
            const { workId } = start([callTools(toolCall("c1", "lookup", {})), reply([text("on")])], { retryDelaysMs: [60_000] });
            const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
            const ended = first.getResult().catch(() => undefined);
            const row = await waitForPause(workId, state);
            expect(row.cause).toEqual(cause);

            await DBOS.cancelWorkflow(workId);
            await ended;
            const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);
            expect(await waitForPause(workId, state)).toEqual(row);

            expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
            expect(await handle.getResult()).toEqual({ reason: "stop", text: "on" });
        }, 30_000);
    }

    it("folds the records of a cut reply before the wait, and a crash folds them again with no second run of a call", async () => {
        marks = [];
        markRuns = 0;
        lookupFailures = [new HostOutage("the vault does not answer")];
        const code = 'await tools.mark({ name: "in the script" }); try { await tools.lookup({}); } catch {}';
        const { workId } = start(
            [
                callTools(toolCall("c1", "mark", { name: "beside it" }), toolCall("c2", "run_script", { description: "Marks and looks up", code })),
                reply([text("on")]),
            ],
            {
                retryDelaysMs: [60_000],
            },
        );
        const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = first.getResult().catch(() => undefined);
        const row = await waitForPause(workId, "retrying");
        expect(row.cause).toEqual({ kind: "host", reason: "service_unavailable" });
        expect(marks).toEqual(["beside it", "in the script"]);

        await DBOS.cancelWorkflow(workId);
        await ended;
        marks = [];
        const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);
        await waitFor(() => marks.length === 2);

        expect(marks).toEqual(["beside it", "in the script"]);
        expect(markRuns).toBe(2);
        expect(await waitForPause(workId, "retrying")).toEqual(row);
        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on" });
        expect(marks).toHaveLength(2);
    }, 30_000);

    it("keeps the record of a completed call beside a refused command, also after a crash", async () => {
        marks = [];
        markRuns = 0;
        lookupFailures = [new AccessRefused("account_frozen", true)];
        const { workId } = start([callTools(toolCall("c1", "mark", { name: "beside it" }), toolCall("c2", "lookup", {})), reply([text("on")])]);
        const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = first.getResult().catch(() => undefined);
        const row = await waitForPause(workId, "paused");
        expect(row.cause).toEqual({ kind: "host", reason: "account_frozen" });
        expect(marks).toEqual(["beside it"]);

        await DBOS.cancelWorkflow(workId);
        await ended;
        marks = [];
        const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);
        await waitFor(() => marks.length === 1);

        expect(await waitForPause(workId, "paused")).toEqual(row);
        expect(markRuns).toBe(1);
        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on" });
    }, 30_000);

    for (const { failed, state, crash } of [
        { failed: () => new AccessRefused("account_frozen", true), state: "paused", crash: false },
        { failed: () => new AccessRefused("account_frozen", true), state: "paused", crash: true },
        { failed: () => new HostOutage(), state: "retrying", crash: true },
    ] as const) {
        it(`keeps the record and the result of a call that ends after the failure beside it (${state}${crash ? ", with a crash" : ""})`, async () => {
            marks = [];
            markRuns = 0;
            lookupFailures = [failed()];
            holdLookup();
            const { workId, current } = start(
                [callTools(toolCall("c1", "late_mark", { name: "after it" }), toolCall("c2", "lookup", {})), reply([text("on")])],
                { retryDelaysMs: [60_000] },
            );
            const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
            const ended = first.getResult().catch(() => undefined);
            const row = await waitForPause(workId, state);
            expect(marks).toEqual(["after it"]);

            if (crash) {
                await DBOS.cancelWorkflow(workId);
                await ended;
                marks = [];
                await DBOS.resumeWorkflow(workId);
                await waitFor(() => marks.length === 1);
                expect(await waitForPause(workId, state)).toEqual(row);
            }
            expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
            expect(await DBOS.retrieveWorkflow(workId).getResult()).toEqual({ reason: "stop", text: "on" });

            expect(marks).toEqual(["after it"]);
            expect(markRuns).toBe(1);
            // The model reads that the call ran, thus it does not call it a second time.
            expect(lastResultsOf(current)).toEqual([
                ["c1", { type: "json", value: { marked: "after it" } }],
                ["c2", { type: "error-text", value: NOT_RUN_TOOL_RESULT }],
            ]);
        }, 30_000);
    }

    it("does not start the call behind a refused call, also after a crash", async () => {
        marks = [];
        markRuns = 0;
        lookupFailures = [new AccessRefused("account_frozen", true)];
        const { workId, current } = start([callTools(toolCall("c1", "lookup", {}), toolCall("c2", "mark", { name: "behind it" })), reply([text("on")])]);
        const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = first.getResult().catch(() => undefined);
        // The row comes before the part, thus a cancel after the row alone can leave the first run with no part.
        await waitFor(() => current.parts.some((part) => part.state === "paused"));

        await DBOS.cancelWorkflow(workId);
        await ended;
        const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);
        await waitFor(() => current.parts.filter((part) => part.state === "paused").length === 2);
        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on" });

        expect({ marks, markRuns }).toEqual({ marks: [], markRuns: 0 });
        expect(lastResultsOf(current)).toEqual([
            ["c1", { type: "error-text", value: NOT_RUN_TOOL_RESULT }],
            ["c2", { type: "error-text", value: NOT_RUN_TOOL_RESULT }],
        ]);
    }, 30_000);

    it("returns to the wait after a crash when the refusal stopped the call beside it", async () => {
        lookupFailures = [new AccessRefused("account_frozen", true)];
        holdLookup();
        const { workId, current } = start([callTools(toolCall("c1", "stopped_by_the_cut", {}), toolCall("c2", "lookup", {})), reply([text("on")])]);
        const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = first.getResult().catch(() => undefined);
        const row = await waitForPause(workId, "paused");
        await waitFor(() => current.parts.some((part) => part.state === "paused"));

        await DBOS.cancelWorkflow(workId);
        await ended;
        const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);
        // The row of the first run is still there, thus the second part proves that the replay came back to the wait.
        await waitFor(() => current.parts.filter((part) => part.state === "paused").length === 2);
        expect(await waitForPause(workId, "paused")).toEqual(row);

        expect(await createWork({ pool, ...WORK_DEPS }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on" });
        expect(lastResultsOf(current)).toEqual([
            ["c1", { type: "error-text", value: STOPPED_TOOL_RESULT }],
            ["c2", { type: "error-text", value: NOT_RUN_TOOL_RESULT }],
        ]);
    }, 30_000);

    it("does not start the call behind a call that a cancel of the workflow ended", async () => {
        markRuns = 0;
        reached = Promise.withResolvers<undefined>();
        const { workId } = start([callTools(toolCall("c1", "ends_at_the_signal", {}), toolCall("c2", "mark", { name: "behind it" }))]);
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = handle.getResult().catch(() => undefined);
        await reached.promise;

        await DBOS.cancelWorkflow(workId);
        await ended;

        expect(markRuns).toBe(0);
    }, 30_000);

    it("ends at a cancel of the workflow during the wait for a call that ignores its signal", async () => {
        lookupFailures = [new HostOutage()];
        holdLookup();
        reached = Promise.withResolvers<undefined>();
        released = Promise.withResolvers<undefined>();
        const { workId, current } = start([callTools(toolCall("c1", "ignores_the_signal", {}), toolCall("c2", "lookup", {}))]);
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = handle.getResult().then(
            () => "completed",
            () => "canceled",
        );
        await reached.promise;

        await DBOS.cancelWorkflow(workId);
        const end = await Promise.race([ended, sleep(15_000, "waits for the call")]);
        released.resolve(undefined);
        await ended;

        expect(end).toBe("canceled");
        expect(current.parts).toEqual([]);
    }, 30_000);

    it("ends a wait in retrying on its timer with the end retry, after the time of the next retry", async () => {
        const { workId, current } = start([failure(503), reply([text("on the timer")])], { retryDelaysMs: [500] });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on the timer" });

        const retrying = current.parts.find((part) => part.state === "retrying");
        const ended = current.parts.at(-1);
        expect(ended).toMatchObject({ state: "running", waiter: WAITER, cause: { kind: "outage" }, pausedAt: retrying?.pausedAt, end: "retry" });
        expect(Date.parse(ended?.endedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(retrying?.retryAt ?? ""));
    });

    it("ends a wait that the abort signal stops with the end abort, and keeps the cause and the start", async () => {
        const { workId, current } = start([failure(402), reply([text("unused")])]);
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const row = await waitForPause(workId, "paused");
        await waitFor(() => current.parts.at(-1)?.state === "paused");

        current.stop.abort();
        await handle.getResult().catch(() => undefined);

        expect(current.parts.at(-1)).toMatchObject({
            state: "running",
            waiter: WAITER,
            cause: { kind: "host", reason: "payment_required" },
            pausedAt: row.pausedAt,
            end: "abort",
        });
        expect(typeof current.parts.at(-1)?.endedAt).toBe("string");
        expect((await queryPausesOfWork(pool, { analysisId: ANALYSIS_ID }, workId))._unsafeUnwrap()).toEqual([]);
    });

    it("moves a wait in retrying to paused on a hold, and the timer no longer retries", async () => {
        const { workId, current } = start([failure(503), reply([text("held, then resumed")])], {
            retryDelaysMs: [60_000],
            authorizer: createLocalRunAuthorizer(),
        });
        (await insertRun(pool, { runId: workId, analysisId: ANALYSIS_ID, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        await waitForPause(workId, "retrying");
        expect(await recordedPauses(workId)).toEqual([]);
        const { rows: before } = await pool.query<{ at: Date }>("SELECT clock_timestamp() AS at");

        expect(await createWork({ pool, ...WORK_DEPS }).hold(session, workId)).toEqual({ kind: "held", workflows: 1 });

        const row = await waitForPause(workId, "paused");
        const held = await recordedPauses(workId);
        expect(held.map(({ cause }) => cause)).toEqual(["outage"]);
        expect(held[0]?.paused_at.getTime()).toBeGreaterThanOrEqual(presentFirst(before).at.getTime());
        expect(row).toMatchObject({ state: "paused", cause: { kind: "outage" }, attempt: 0 });
        expect(row.retryAt).toBeUndefined();
        await waitFor(() => current.parts.at(-1)?.state === "paused");
        expect(current.parts.map((part) => part.state)).toEqual(["retrying", "paused"]);
        expect(current.parts[1]).toMatchObject({ waiter: WAITER, pausedAt: current.parts[0]?.pausedAt });
        expect(row.waiter).toEqual(WAITER);
        expect(current.script.calls).toHaveLength(1);
        expect(await createWork({ pool, ...WORK_DEPS }).hold(session, workId)).toEqual({ kind: "held", workflows: 0 });

        await createWork({ pool, ...WORK_DEPS }).resume(session, workId);
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "held, then resumed" });
        expect(current.script.calls).toHaveLength(2);
        expect(current.parts.at(-1)).toMatchObject({ state: "running", pausedAt: current.parts[0]?.pausedAt, end: "resume" });
    });

    it("keeps the deadline of a retry across a crash", async () => {
        const { workId } = start([failure(503), reply([text("on time")])], { retryDelaysMs: [4_000] });
        const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = first.getResult().catch(() => undefined);
        const row = await waitForPause(workId, "retrying");
        const retryAt = Date.parse(row.retryAt ?? "");

        await DBOS.cancelWorkflow(workId);
        await ended;
        const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on time" });
        // A deadline that the recovery made again would put the retry one whole delay after the resume.
        expect(Date.now()).toBeLessThan(retryAt + 2_500);
    }, 30_000);

    it("keeps a partial reply as an interrupted reply, and asks the model to continue it", async () => {
        const { workId, current } = start(
            [{ breakAfter: [text("Half of the ")], error: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }, reply([text("answer.")])],
            {
                live: true,
            },
        );
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        await waitForPause(workId, "paused");
        await createWork({ pool, ...WORK_DEPS }).resume(session, workId);

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "answer." });
        const prompt = JSON.stringify(current.script.calls[1]?.prompt);
        expect(prompt).toContain("Half of the ");
        expect(prompt).toContain(CONTINUE_REQUEST.slice(1, 40));
    });

    it("returns to the same wait after a crash, and sends no request again", async () => {
        const { workId, current } = start([failure(402), reply([text("after the crash")])]);
        const first = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const ended = first.getResult().catch(() => undefined);
        await waitForPause(workId, "paused");

        await DBOS.cancelWorkflow(workId);
        // The cancelled execution leaves its wait at the next cancel check of its `recv`.
        await ended;
        const handle = await DBOS.resumeWorkflow<{ reason: string; text: string }>(workId);
        const row = await waitForPause(workId, "paused");
        expect(row.cause).toEqual({ kind: "host", reason: "payment_required" });
        expect(current.script.calls).toHaveLength(1);

        await createWork({ pool, ...WORK_DEPS }).resume(session, workId);
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "after the crash" });
        expect(current.script.calls).toHaveLength(2);
    }, 30_000);
});

describe("the paused work of an analysis", () => {
    it("lists a waiting workflow, skips a row of an ended one, and refuses a different analysis", async () => {
        const { workId } = start([failure(402), reply([text("ok")])]);
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        await waitForPause(workId, "paused");
        await pool.query(
            `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at)
             VALUES ('wf-ended', 'work-ended', 'run', $1, 'paused', '{"kind":"outage"}', 0, 'pause:x', NOW())`,
            [ANALYSIS_ID],
        );

        const surface = createWork({ pool, ...WORK_DEPS });
        const listed = await surface.list(ANALYSIS_ID);
        expect(listed.map((work) => work.workId)).toContain(workId);
        expect(listed.map((work) => work.workId)).not.toContain("work-ended");
        const { rows } = await pool.query("SELECT 1 FROM cortex_paused_work WHERE workflow_id = 'wf-ended'");
        expect(rows).toHaveLength(0);

        const elsewhere = { ...session, scope: { kind: "analysis" as const, analysisId: "a-other", projectId: "p1" } };
        expect(await surface.resume(elsewhere, workId)).toEqual({ kind: "not_found" });
        expect(await surface.resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        await handle.getResult();
    });

    it("sends one message for two resumes of one pause, and the message does not end a later pause", async () => {
        const { workId, current } = start([failure(402), failure(402), reply([text("third time")])]);
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        const first = await waitForPause(workId, "paused");

        const surface = createWork({ pool, ...WORK_DEPS });
        await Promise.all([surface.resume(session, workId), surface.resume(session, workId)]);
        await waitFor(() => current.script.calls.length === 2);
        const second = await waitForPause(workId, "paused");
        expect(second.topic).not.toBe(first.topic);
        // A second message of the first resume would end the second pause within a poll of its `recv`.
        await sleep(500);
        expect((await queryPausesOfWork(pool, { analysisId: ANALYSIS_ID }, workId))._unsafeUnwrap()).toMatchObject([{ topic: second.topic }]);
        expect(current.script.calls).toHaveLength(2);

        await surface.resume(session, workId);
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "third time" });
    });
});

function runSessionOf(runId: string): RunSession {
    return {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
        provenance: { agentId: "pause-agent", callPath: ["pause-agent"] },
        runFrame: { runId },
        auth: makeLocalAuth(),
    };
}

/** A run authorizer that records each suspend and renew, and refuses a renewal while `refusal` is set. */
function recordingAuthorizer(): RunAuthorizer & { suspended: string[]; renewed: string[]; refusal?: string } {
    const recording: RunAuthorizer & { suspended: string[]; renewed: string[]; refusal?: string } = {
        ...createLocalRunAuthorizer(),
        suspended: [],
        renewed: [],
        suspend: (runSession, reason) => {
            recording.suspended.push(`${runSession.runFrame.runId}:${reason}`);
            return okAsync(undefined);
        },
        renew: (runSession) => {
            if (recording.refusal !== undefined) return errAsync({ reason: recording.refusal, suspend: false });
            recording.renewed.push(runSession.runFrame.runId);
            return okAsync(undefined);
        },
    };
    return recording;
}

describe("the run credential of paused work", () => {
    it("renews nothing and sends nothing when another person resumes the run, or when its row has no person", async () => {
        const authorizer = recordingAuthorizer();
        const surface = createWork({ pool, ...WORK_DEPS, runAuthorizer: authorizer });
        const refusedFor = (userId: string | null) =>
            ({ kind: "refused", cause: "other_person", userId, reason: "only the person who started the work resumes it" }) as const;
        const owned = start([failure(402), reply([text("never")])], { authorizer }).workId;
        const unowned = start([failure(402), reply([text("never")])], { authorizer, userId: null }).workId;
        await Promise.all([owned, unowned].map((workId) => DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId)));
        await Promise.all([owned, unowned].map((workId) => waitForPause(workId, "paused")));

        expect(await surface.resume({ ...session, identity: { user: "u-2", org: "org-1" } }, owned)).toEqual(refusedFor("u-1"));
        expect(await surface.resume(session, unowned)).toEqual(refusedFor(null));

        expect(authorizer.renewed).toEqual([]);
        const sent = await pool.query("SELECT 1 FROM dbos.notifications WHERE destination_uuid = ANY($1::text[])", [[owned, unowned]]);
        expect(sent.rows).toEqual([]);
        expect((await surface.list(ANALYSIS_ID)).filter((item) => [owned, unowned].includes(item.workId))).toMatchObject([
            { waiting: [{ state: "paused" }] },
            { waiting: [{ state: "paused" }] },
        ]);
        await Promise.all([owned, unowned].map((workId) => DBOS.cancelWorkflow(workId)));
    });

    it("suspends the credential at a pause for a person, keeps the run session on the row, and renews it at the resume", async () => {
        const authorizer = recordingAuthorizer();
        const { workId } = start([failure(402), reply([text("renewed")])], { authorizer });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        const row = await waitForPause(workId, "paused");
        expect(row.runSession).toEqual(runSessionOf(workId));
        expect(row.userId).toBe("u-1");
        await waitFor(() => authorizer.suspended.length === 1);
        expect(authorizer.suspended).toEqual([`${workId}:paused:host`]);

        expect(await createWork({ pool, ...WORK_DEPS, runAuthorizer: authorizer }).resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(authorizer.renewed).toEqual([workId]);
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "renewed" });
    });

    it("suspends a wait that a person holds, and renews it at the resume", async () => {
        const authorizer = recordingAuthorizer();
        const { workId } = start([failure(503), reply([text("held and renewed")])], { retryDelaysMs: [60_000], authorizer });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        await waitForPause(workId, "retrying");
        expect(authorizer.suspended).toEqual([]);

        const surface = createWork({ pool, ...WORK_DEPS, runAuthorizer: authorizer });
        expect(await surface.hold(session, workId)).toEqual({ kind: "held", workflows: 1 });
        const row = await waitForPause(workId, "paused");
        expect(row.runSession).toEqual(runSessionOf(workId));
        await waitFor(() => authorizer.suspended.length === 1);
        expect(authorizer.suspended).toEqual([`${workId}:paused:outage`]);
        expect((await readRunCredentialState(pool, { workflowId: workId, workId }))._unsafeUnwrap()).toEqual({ live: true, suspended: true });

        expect(await surface.resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(authorizer.renewed).toEqual([workId]);
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "held and renewed" });
    });

    it("keeps the wait for a renewal through a failed read, and tells that it waited", async () => {
        const workId = rig.nextWorkflowId("pause-");
        const handle = await DBOS.startWorkflow(renewalAfterFailedRead, { workflowID: workId })(workId);
        expect(await handle.getResult()).toBe(true);
    });

    for (const { when, answer } of [
        { when: "the database does not answer", answer: undefined },
        { when: "a pause holds the credential suspended", answer: "SELECT true AS live, true AS suspended" },
    ]) {
        it(`a stop ends the wait for an outage while ${when}`, async () => {
            const stop = new AbortController();
            const logger = createCapturingLogger();
            const stopsAtRead: Querier & Connectable = {
                connect: () => pool.connect(),
                query: <R extends QueryResultRow>() => {
                    stop.abort();
                    return answer === undefined ? Promise.reject(new Error("the database restarts")) : pool.query<R>(answer);
                },
            };
            outageWait = { pool: stopsAtRead, stop: stop.signal, logger };
            const workId = rig.nextWorkflowId();
            const handle = await DBOS.startWorkflow(waitOutOutage, { workflowID: workId })(workId);

            expect(await handle.getResult()).toBe(true);
            expect(logger.records.filter((record) => record.level === "error").map(({ fields }) => fields.code)).toEqual(["work_outage"]);
        }, 10_000);
    }

    it("writes no error record for an outage after a stop", async () => {
        const logger = createCapturingLogger();
        outageWait = { pool, stop: AbortSignal.abort(), logger };
        const workId = rig.nextWorkflowId();
        const handle = await DBOS.startWorkflow(waitOutOutage, { workflowID: workId })(workId);

        expect(await handle.getResult()).toBe(true);
        expect(logger.records.filter((record) => record.level === "error")).toEqual([]);
    });

    it("does not suspend a wait that the timer ends", async () => {
        const authorizer = recordingAuthorizer();
        const { workId } = start([failure(503), reply([text("on the timer")])], { retryDelaysMs: [500], authorizer });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);

        expect(await handle.getResult()).toEqual({ reason: "stop", text: "on the timer" });
        expect(authorizer.suspended).toEqual([]);
    });

    it("keeps the work paused when the host refuses the renewal, and sends no resume", async () => {
        const authorizer = recordingAuthorizer();
        authorizer.refusal = "only the subject can renew";
        const { workId, current } = start([failure(402), reply([text("after the refusal")])], { authorizer });
        const handle = await DBOS.startWorkflow(pausingLoop, { workflowID: workId })(workId);
        await waitForPause(workId, "paused");

        const surface = createWork({ pool, ...WORK_DEPS, runAuthorizer: authorizer });
        expect(await surface.resume(session, workId)).toEqual({ kind: "refused", cause: "renewal_refused", reason: "only the subject can renew" });
        // A sent resume would end the wait within a poll of its `recv`.
        await sleep(500);
        expect((await queryPausesOfWork(pool, { analysisId: ANALYSIS_ID }, workId))._unsafeUnwrap()).toHaveLength(1);
        expect(current.script.calls).toHaveLength(1);

        authorizer.refusal = undefined;
        expect(await surface.resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        expect(await handle.getResult()).toEqual({ reason: "stop", text: "after the refusal" });
    });
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error("the condition did not hold in time");
        await sleep(25);
    }
}
