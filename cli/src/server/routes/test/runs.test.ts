import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { errAsync, ok, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";
import {
    createRunEventStream,
    UnknownRunError,
    type ApprovePlanInput,
    type ApprovePlanRefusal,
    type CortexRunRow,
    type DbError,
    type PlanApproval,
    type PlanPage,
    type PlanPageEntry,
    type PlanRecord,
    type RetryRunInput,
    type RetryRunRefusal,
    type RunArtifactCount,
    type RunRetry,
    type RunStepCounts,
    type StepExecutionRow,
} from "@inflexa-ai/harness";
import type { Querier } from "@inflexa-ai/harness/state/db.js";

import type { ChatPart } from "@inflexa-ai/harness/contracts/index.js";

import type { CancelRunResult, SandboxReadiness } from "../../../api/runs.ts";
import type { ServerBootState } from "../../../api/server.ts";
import { describeClientError, type ClientOpts } from "../../../client/api.ts";
import { retryRun } from "../../../client/runs.ts";
import { insertAnchor, upsertLlmUsage } from "../../../db/primary_mutation.ts";
import { db } from "../../../db/primary.ts";
import { listAnalysisPage, listSeenRunIds } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { workspaceRootForAnalysisId } from "../../../modules/analysis/output.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { readRuntime } from "../../../test_support/fake_pool.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import type { ServerBoot } from "../../boot.ts";
import type { ServerEnv } from "../../http.ts";
import { lockProjects } from "../../../modules/project/project.ts";
import { __resetTurnsForTest, refuseNewTurns, startTurn } from "../../turns.ts";
import { anchorRoutes } from "../anchors.ts";
import { DEFAULT_RUN_ROUTES_OPTS, planStepNames, runAsksOf, planTitleOf, runRoutes, type RunRoutesOpts } from "../runs.ts";
import { anyOf, anything, objectContaining } from "../../../test_support/matchers.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";

// The routes under the mount path of the app, with no bearer check and no analysis guard: `app.test.ts` covers
// those. Each harness read is a fake, because each needs Postgres or DBOS. A test reads a body as `unknown`.
// It asserts the body with `toEqual` or `toHaveProperty`, or it parses a schema below that names only the
// fields that the test computes on. The schemas are loose, thus each other field stays on the parsed value.

const maybe = z.json().optional();
const runListBody = z.looseObject({
    runs: z.array(
        z.looseObject({
            runId: z.string(),
            planId: maybe,
            planTitle: maybe,
            usage: maybe,
            artifactCount: maybe,
            resultCount: maybe,
            doneSteps: maybe,
            runningSteps: maybe,
            totalSteps: maybe,
            retryKeepsSteps: maybe,
            ask: maybe,
        }),
    ),
});
const runDetailBody = z.looseObject({
    steps: z.array(z.looseObject({ stepId: z.string(), status: z.string() })),
    planId: maybe,
    plan: maybe,
    artifactCount: maybe,
    resultCount: maybe,
    doneSteps: maybe,
    runningSteps: maybe,
    totalSteps: maybe,
    retryKeepsSteps: maybe,
});
const planViewBody = z.looseObject({
    plan: z.looseObject({ parentPlanId: maybe }).nullable(),
    parentPlanId: maybe,
    runIds: z.array(z.string()),
    hasMoreRuns: maybe,
});
const planListBody = z.looseObject({ plans: z.array(z.looseObject({ newestRunId: maybe, title: maybe })) });

const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;
// The routes only pass the pool to the injected reads, and the stream test passes it to the harness reader,
// whose ledger reads find no rows in this pool. Thus a stand-in object is enough.
const pool: Querier = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
const runtime = readRuntime(pool);
type Runtime = typeof runtime;

const readyBoot: ServerBoot<Runtime> = {
    state: () => ({ ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } }),
    runtime: () => runtime,
    start: () => Promise.resolve(),
};

function failing(name: string): () => never {
    return () => {
        throw new Error(`the test did not expect a call of ${name}`);
    };
}

const OPEN_ASK = {
    askId: "ask-1",
    handle: "run-r1",
    question: "Which column is the batch?",
    options: [
        { id: "a", label: "batch_id" },
        { id: "b", label: "plate" },
    ],
    fallback: "batch_id",
    fallbackOption: "a",
    fallbackAt: "2026-12-02T10:00:00.000Z",
};

const UNEXPECTED: RunRoutesOpts<Runtime> = {
    listRuns: failing("listRuns"),
    listThreadRuns: failing("listThreadRuns"),
    listActiveRuns: failing("listActiveRuns"),
    getRun: failing("getRun"),
    countArtifacts: failing("countArtifacts"),
    countSteps: failing("countSteps"),
    countKeptSteps: failing("countKeptSteps"),
    readSynthesis: failing("readSynthesis"),
    readMethods: failing("readMethods"),
    listSteps: failing("listSteps"),
    loadPlan: failing("loadPlan"),
    loadPlanRecord: failing("loadPlanRecord"),
    listPlanRunIds: failing("listPlanRunIds"),
    listPlans: failing("listPlans"),
    subscribeRun: failing("subscribeRun"),
    cancelRun: failing("cancelRun"),
    decisionsOf: failing("decisionsOf"),
    personMessagesOf: failing("personMessagesOf"),
    runAsks: () => Promise.resolve(new Map()),
    answerRunAsk: failing("answerRunAsk"),
    readiness: failing("readiness"),
    healFarm: failing("healFarm"),
    approvePlan: failing("approvePlan"),
    retryRun: failing("retryRun"),
    // An analysis whose current chat is "current" and which has an older chat "older".
    threadOfNewRun: (_runtime, _analysisId, threadId) => okAsync(threadId === "older" ? null : (threadId ?? "current")),
    // The legacy move reads the disk; a test that asks for it replaces this.
    moveLegacySiblings: () => undefined,
    passSources: () => Promise.resolve(),
};

/** The routes over a sandbox that can start, unless `opts` gives a refusal. */
function appWith(opts: Partial<RunRoutesOpts<Runtime>>, boot: ServerBoot<Runtime> = readyBoot): Hono<ServerEnv<Runtime>> {
    return new Hono<ServerEnv<Runtime>>().route(
        "/api/v1/analyses/:analysisId",
        runRoutes(boot, {
            ...UNEXPECTED,
            countArtifacts: () => okAsync([]),
            countSteps: () => okAsync([]),
            countKeptSteps: () => okAsync(new Map()),
            personMessagesOf: () => Promise.resolve([]),
            ...opts,
        }),
    );
}

/** A run of the ledger, with the fields that the routes read. */
function runRow(overrides: Partial<CortexRunRow> & Pick<CortexRunRow, "runId" | "analysisId">): CortexRunRow {
    return {
        threadId: null,
        workflowName: "executeAnalysis",
        status: "completed",
        startedAt: "2026-10-01T10:00:00.000Z",
        completedAt: "2026-10-01T10:05:00.000Z",
        error: null,
        synthesisStatus: null,
        synthesisReason: null,
        parts: null,
        mandateId: null,
        planId: null,
        userId: null,
        retriedFromRunId: null,
        retriedBy: null,
        ...overrides,
    };
}

function stepRow(overrides: Partial<StepExecutionRow> & Pick<StepExecutionRow, "runId" | "stepId">): StepExecutionRow {
    return {
        analysisId: "a",
        wave: 0,
        agentId: "bio",
        agentName: null,
        promptHash: null,
        reusedFromRunId: null,
        status: "completed",
        startedAt: "2026-10-01T10:01:00.000Z",
        completedAt: "2026-10-01T10:02:00.000Z",
        durationMs: 60_000,
        error: null,
        attempts: 1,
        models: [],
        lastErrorClass: null,
        finishReason: null,
        hitMaxSteps: false,
        blockedReason: null,
        childWorkflowId: null,
        ...overrides,
    };
}

/** A stored plan document that the harness plan schema accepts. `steps` is `[id, dependsOn]` for each step. */
function planDocument(steps: ReadonlyArray<readonly [string, readonly string[]]>, title = "Liver DE"): unknown {
    return {
        title,
        analytical_narrative: "why",
        created_at: "2026-10-01T00:00:00.000Z",
        steps: steps.map(([id, dependsOn]) => ({
            id,
            name: `Name of ${id}`,
            track: "1",
            step_type: "analysis",
            question: "Which genes change?",
            acceptance_criteria: [],
            depends_on: dependsOn,
            maxSteps: 10,
            agent: "rna-seq",
        })),
    };
}

function planRecord(overrides: Partial<PlanRecord> = {}): PlanRecord {
    return {
        planId: "pln-0000000a",
        plan: planDocument([["T1S1", []]]),
        parentPlanId: null,
        supersededBy: null,
        createdAt: "2026-10-01T00:00:00.000Z",
        ...overrides,
    };
}

/** A new analysis row in the test database. */
function seedAnalysis(): string {
    const now = Date.now();
    const anchorId = randomUUIDv7();
    insertAnchor({ id: anchorId, createdAt: now, updatedAt: now, cachedPath: `/tmp/${anchorId}`, markerWritten: false, lastSeen: now })._unsafeUnwrap();
    const id = randomUUIDv7();
    insertTestAnalysis({ id, createdAt: now, updatedAt: now, name: asStr256("liver"), slug: `liver-${id}`, anchorId, projectId: "p1" });
    return id;
}

/** One call of the local ledger, under the run (and step) that `where` names. */
function seedUsage(analysisId: string, where: { runId: string; stepId?: string }, inputTokens: number): void {
    upsertLlmUsage({
        recordKey: randomUUIDv7(),
        recordedAt: Date.now(),
        agentId: "bio",
        callPath: "bio",
        scopeKind: "analysis",
        scopeId: analysisId,
        runId: where.runId,
        stepId: where.stepId,
        usage: { inputTokens },
    })._unsafeUnwrap();
}

/** The `data:` frames of a finished SSE body. */
async function sseFrames(response: Response): Promise<unknown[]> {
    const text = await response.text();
    return text
        .split("\n\n")
        .filter((block) => block.startsWith("data: "))
        .map((block): unknown => parsedJson(block.slice("data: ".length), z.json()));
}

beforeEach(() => {
    freshDb();
});

describe("GET {A}/runs", () => {
    test("each run carries its plan title and its usage; each distinct plan loads one time", async () => {
        const analysisId = seedAnalysis();
        const rows = [
            runRow({ runId: "r1", analysisId, planId: "p1", status: "running", completedAt: null }),
            runRow({ runId: "r2", analysisId, planId: "p1" }),
            runRow({ runId: "r3", analysisId }),
        ];
        const planLoads: string[] = [];
        seedUsage(analysisId, { runId: "r1" }, 10);
        seedUsage(analysisId, { runId: "r1", stepId: "s1" }, 5);

        const app = appWith({
            listRuns: (_pool, id, page) => okAsync({ rows: id === analysisId ? rows.slice(page.offset, page.offset + page.limit) : [], total: 3 }),
            loadPlan: (_pool, planId) => {
                planLoads.push(planId);
                return okAsync({ title: "  Liver DE  " });
            },
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs`)));

        expect(planLoads).toEqual(["p1"]);
        expect(list).toMatchObject({ total: 3, page: 0, perPage: 100, hasMore: false });
        expect(list.runs.map((run) => [run.runId, run.planTitle, run.usage])).toEqual([
            ["r1", "Liver DE", { calls: 2, inputTokens: 15 }],
            ["r2", "Liver DE", undefined],
            ["r3", undefined, undefined],
        ]);
        expect(list.runs[0]).toMatchObject({ workflowId: "r1", status: "running", completedAt: null, threadId: null });
    });

    test("a run whose run agent asks carries the open ask, and a failed read costs only the asks", async () => {
        const analysisId = seedAnalysis();
        const rows = [runRow({ runId: "r1", analysisId }), runRow({ runId: "r2", analysisId })];
        const asks = appWith({ listRuns: () => okAsync({ rows, total: 2 }), runAsks: () => Promise.resolve(new Map([["r2", OPEN_ASK]])) });
        const failed = appWith({ listRuns: () => okAsync({ rows, total: 2 }), runAsks: () => Promise.reject(new Error("the attention read failed")) });

        const list = runListBody.parse(await jsonBody(asks.request(`/api/v1/analyses/${analysisId}/runs`)));
        const degraded = runListBody.parse(await jsonBody(failed.request(`/api/v1/analyses/${analysisId}/runs`)));

        expect(list.runs.map((run) => [run.runId, run.ask])).toEqual([
            ["r1", undefined],
            ["r2", OPEN_ASK],
        ]);
        expect(degraded.runs.map((run) => [run.runId, run.ask])).toEqual([
            ["r1", undefined],
            ["r2", undefined],
        ]);
    });

    test("the open asks of the runs are the open asks of the run agents, by run id", async () => {
        const runs = { openAsksOf: () => Promise.resolve([{ ...OPEN_ASK, runId: "r1" }]) };

        expect([...(await runAsksOf(runs, "a1"))]).toEqual([["r1", OPEN_ASK]]);
    });

    test("each run carries its plan id, or null, and the list reads no plan record and no run ids", async () => {
        const analysisId = seedAnalysis();
        const rows = [runRow({ runId: "r1", analysisId, planId: "p1" }), runRow({ runId: "r2", analysisId })];
        const app = appWith({ listRuns: () => okAsync({ rows, total: 2 }), loadPlan: () => okAsync(null) });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs`)));

        expect(list.runs.map((run) => [run.runId, run.planId])).toEqual([
            ["r1", "p1"],
            ["r2", null],
        ]);
    });

    test("each run carries the artifact count of one grouped read, and a run with no entry gets 0", async () => {
        const analysisId = seedAnalysis();
        const reads: string[][] = [];
        const app = appWith({
            listRuns: () => okAsync({ rows: [runRow({ runId: "r1", analysisId }), runRow({ runId: "r2", analysisId })], total: 2 }),
            countArtifacts: (_pool, id, runIds) => {
                reads.push([id, ...runIds]);
                return okAsync([{ runId: "r1", count: 3, results: 2 }]);
            },
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs`)));

        expect(list.runs.map((run) => [run.runId, run.artifactCount, run.resultCount])).toEqual([
            ["r1", 3, 2],
            ["r2", 0, 0],
        ]);
        expect(reads).toEqual([[analysisId, "r1", "r2"]]);
    });

    test.each([1, 200])("a page of %i runs sends one count read", async (perPage) => {
        const analysisId = seedAnalysis();
        const rows = Array.from({ length: perPage }, (_, index) => runRow({ runId: `r${index}`, analysisId }));
        let reads = 0;
        const app = appWith({
            listRuns: (_pool, _id, page) => okAsync({ rows: rows.slice(0, page.limit), total: perPage }),
            countArtifacts: () => {
                reads += 1;
                return okAsync<RunArtifactCount[]>([]);
            },
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?perPage=${perPage}`)));

        expect(list.runs).toHaveLength(perPage);
        expect(reads).toBe(1);
    });

    test("a failed count read costs the count, never the response", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            listRuns: () => okAsync({ rows: [runRow({ runId: "r1", analysisId })], total: 1 }),
            countArtifacts: () => errAsync({ type: "query_failed", op: "test", cause: "down" }),
        });
        const response = await app.request(`/api/v1/analyses/${analysisId}/runs`);
        const list = runListBody.parse(await jsonBody(response));

        expect(response.status).toBe(200);
        expect(list.runs).toHaveLength(1);
        expect(list.runs[0]).not.toHaveProperty("artifactCount");
        expect(list.runs[0]).not.toHaveProperty("resultCount");
    });

    test("each run carries its step counts from one grouped read, and a run with no step gets 0 for each count", async () => {
        const analysisId = seedAnalysis();
        const reads: string[][] = [];
        const app = appWith({
            listRuns: () => okAsync({ rows: [runRow({ runId: "r1", analysisId }), runRow({ runId: "r2", analysisId })], total: 2 }),
            countSteps: (_pool, id, runIds) => {
                reads.push([id, ...runIds]);
                // Two steps completed, one runs, and two wait: the waiting steps count in the total only.
                return okAsync([{ runId: "r1", doneSteps: 2, runningSteps: 1, totalSteps: 5 }]);
            },
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs`)));

        expect(list.runs.map((run) => [run.runId, run.doneSteps, run.runningSteps, run.totalSteps])).toEqual([
            ["r1", 2, 1, 5],
            ["r2", 0, 0, 0],
        ]);
        expect(reads).toEqual([[analysisId, "r1", "r2"]]);
    });

    test.each([1, 200])("a page of %i runs sends one step count read", async (perPage) => {
        const analysisId = seedAnalysis();
        const rows = Array.from({ length: perPage }, (_, index) => runRow({ runId: `r${index}`, analysisId }));
        let reads = 0;
        const app = appWith({
            listRuns: (_pool, _id, page) => okAsync({ rows: rows.slice(0, page.limit), total: perPage }),
            countSteps: () => {
                reads += 1;
                return okAsync<RunStepCounts[]>([]);
            },
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?perPage=${perPage}`)));

        expect(list.runs).toHaveLength(perPage);
        expect(reads).toBe(1);
    });

    test("a failed step count read costs the counts, never the response", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            listRuns: () => okAsync({ rows: [runRow({ runId: "r1", analysisId })], total: 1 }),
            countSteps: () => errAsync({ type: "query_failed", op: "test", cause: "down" }),
        });
        const response = await app.request(`/api/v1/analyses/${analysisId}/runs`);
        const list = runListBody.parse(await jsonBody(response));

        expect(response.status).toBe(200);
        expect(list.runs).toHaveLength(1);
        for (const field of ["doneSteps", "runningSteps", "totalSteps"]) expect(list.runs[0]).not.toHaveProperty(field);
    });

    test("each run tells how many steps its retry keeps from one grouped read, and null when no retry accepts it", async () => {
        const analysisId = seedAnalysis();
        const reads: string[][] = [];
        const rows = ["r1", "r2", "r3"].map((runId) => runRow({ runId, analysisId }));
        const app = appWith({
            listRuns: () => okAsync({ rows, total: 3 }),
            countKeptSteps: (_pool, id, runIds) => {
                reads.push([id, ...runIds]);
                return okAsync(
                    new Map([
                        ["r1", 2],
                        ["r2", 0],
                    ]),
                );
            },
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs`)));

        expect(list.runs.map((run) => [run.runId, run.retryKeepsSteps])).toEqual([
            ["r1", 2],
            ["r2", 0],
            ["r3", null],
        ]);
        expect(reads).toEqual([[analysisId, "r1", "r2", "r3"]]);
    });

    test("the run tells how many steps its retry keeps", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            listSteps: () => okAsync([]),
            countKeptSteps: (_pool, id, runIds) => okAsync(new Map(id === analysisId && runIds.join() === "r1" ? [["r1", 2]] : [])),
        });
        const detail = runDetailBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/run/r1`)));

        expect(detail.retryKeepsSteps).toBe(2);
    });

    test("a failed read of the kept steps costs the field, never the response", async () => {
        const analysisId = seedAnalysis();
        const row = runRow({ runId: "r1", analysisId });
        const app = appWith({
            listRuns: () => okAsync({ rows: [row], total: 1 }),
            getRun: () => okAsync(row),
            listSteps: () => okAsync([]),
            countKeptSteps: () => errAsync({ type: "query_failed", op: "test", cause: "down" }),
        });
        const list = await app.request(`/api/v1/analyses/${analysisId}/runs`);
        const detail = await app.request(`/api/v1/analyses/${analysisId}/run/r1`);

        expect([list.status, detail.status]).toEqual([200, 200]);
        expect(runListBody.parse(await jsonBody(list)).runs[0]).not.toHaveProperty("retryKeepsSteps");
        expect(runDetailBody.parse(await jsonBody(detail))).not.toHaveProperty("retryKeepsSteps");
    });

    test("a plan that cannot be read costs its title, never the row", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            listRuns: () => okAsync({ rows: [runRow({ runId: "r1", analysisId, planId: "p1" })], total: 1 }),
            loadPlan: () => errAsync({ type: "query_failed", op: "test", cause: new Error("down") }),
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs`)));
        expect(list.runs.map((run) => run.runId)).toEqual(["r1"]);
        expect(list.runs[0]?.planTitle).toBeUndefined();
    });

    test("`active=true` pages the runs that are not terminal", async () => {
        const analysisId = seedAnalysis();
        const active = [runRow({ runId: "a1", analysisId, status: "running" }), runRow({ runId: "a2", analysisId, status: "running" })];
        const app = appWith({ listActiveRuns: () => okAsync(active), loadPlan: () => okAsync(null) });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?active=true&perPage=1&page=1`)));
        expect(list.runs.map((run) => run.runId)).toEqual(["a2"]);
        expect(list).toMatchObject({ total: 2, page: 1, perPage: 1, hasMore: false });
    });

    test("`q` reaches the page read unchanged, and `total` is the count that the read answers", async () => {
        const analysisId = seedAnalysis();
        const matching = Array.from({ length: 150 }, (_, index) => runRow({ runId: `v${index}`, analysisId }));
        const reads: { q?: string; limit: number; offset: number }[] = [];
        const app = appWith({
            listRuns: (_pool, _id, query) => {
                reads.push(query);
                return okAsync({ rows: matching.slice(query.offset, query.offset + query.limit), total: matching.length });
            },
            loadPlan: () => okAsync(null),
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?q=Volcano%2050%25_&perPage=100`)));

        expect(reads).toEqual([{ q: "Volcano 50%_", limit: 100, offset: 0 }]);
        expect(list.runs).toHaveLength(100);
        expect(list).toMatchObject({ total: 150, hasMore: true });
    });

    test("`q` with `active=true` reaches the active read, and `total` counts the selected runs", async () => {
        const analysisId = seedAnalysis();
        const reads: { q?: string }[] = [];
        const app = appWith({
            listActiveRuns: (_pool, _id, filter) => {
                reads.push(filter);
                return okAsync([runRow({ runId: "a1", analysisId, status: "running" })]);
            },
            loadPlan: () => okAsync(null),
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?active=true&q=volcano`)));

        expect(reads).toEqual([{ q: "volcano" }]);
        expect(list.runs.map((run) => run.runId)).toEqual(["a1"]);
        expect(list).toHaveProperty("total", 1);
    });

    test("`q` with `threadId` reaches the thread read, and `total` stays a lower bound", async () => {
        const analysisId = seedAnalysis();
        const reads: { threadId: string; q?: string; limit: number; offset: number }[] = [];
        const app = appWith({
            listThreadRuns: (_pool, _id, threadId, query) => {
                reads.push({ threadId, ...query });
                return okAsync([runRow({ runId: "t1", analysisId, threadId }), runRow({ runId: "t2", analysisId, threadId })]);
            },
            loadPlan: () => okAsync(null),
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?threadId=th&q=volcano&perPage=1`)));

        expect(reads).toEqual([{ threadId: "th", q: "volcano", limit: 2, offset: 0 }]);
        expect(list.runs.map((run) => run.runId)).toEqual(["t1"]);
        expect(list).toMatchObject({ total: 2, hasMore: true });
    });

    test("`active=true` takes precedence over `threadId` when `q` is present", async () => {
        const analysisId = seedAnalysis();
        const reads: { q?: string }[] = [];
        const app = appWith({
            listActiveRuns: (_pool, _id, filter) => {
                reads.push(filter);
                return okAsync([runRow({ runId: "r1", analysisId, threadId: "t2", status: "running" })]);
            },
            loadPlan: () => okAsync(null),
        });
        const list = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?active=true&threadId=t1&q=volcano`)));

        expect(reads).toEqual([{ q: "volcano" }]);
        expect(list.runs.map((run) => run.runId)).toEqual(["r1"]);
        expect(list).toHaveProperty("total", 1);
    });

    test("an empty `q` gives no `q` to the read of any branch", async () => {
        const analysisId = seedAnalysis();
        const defaultReads: object[] = [];
        const threadReads: object[] = [];
        const activeReads: object[] = [];
        const app = appWith({
            listRuns: (_pool, _id, query) => {
                defaultReads.push(query);
                return okAsync({ rows: [], total: 0 });
            },
            listThreadRuns: (_pool, _id, _threadId, query) => {
                threadReads.push(query);
                return okAsync([]);
            },
            listActiveRuns: (_pool, _id, filter) => {
                activeReads.push(filter);
                return okAsync([]);
            },
        });
        await app.request(`/api/v1/analyses/${analysisId}/runs?q=`);
        await app.request(`/api/v1/analyses/${analysisId}/runs?threadId=th&q=`);
        await app.request(`/api/v1/analyses/${analysisId}/runs?active=true&q=`);

        expect(defaultReads).toEqual([{ limit: 100, offset: 0 }]);
        expect(threadReads).toEqual([{ limit: 101, offset: 0 }]);
        expect(activeReads).toEqual([{}]);
        for (const read of [...defaultReads, ...threadReads, ...activeReads]) expect(read).not.toHaveProperty("q");
    });

    test("`threadId` reads one row past the page to tell that a later page has runs", async () => {
        const analysisId = seedAnalysis();
        const threadRuns = ["t1", "t2", "t3"].map((runId) => runRow({ runId, analysisId, threadId: "th" }));
        const reads: { threadId: string; limit: number; offset: number }[] = [];
        const app = appWith({
            listThreadRuns: (_pool, _id, threadId, page) => {
                reads.push({ threadId, ...page });
                return okAsync(threadRuns.slice(page.offset, page.offset + page.limit));
            },
        });
        const first = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?threadId=th&perPage=2`)));
        expect(reads).toEqual([{ threadId: "th", limit: 3, offset: 0 }]);
        expect(first.runs.map((run) => run.runId)).toEqual(["t1", "t2"]);
        expect(first.hasMore).toBe(true);

        const last = runListBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/runs?threadId=th&perPage=2&page=1`)));
        expect(last.runs.map((run) => run.runId)).toEqual(["t3"]);
        expect(last).toMatchObject({ total: 3, hasMore: false });
    });

    test("500 `internal_error` when the ledger read fails", async () => {
        const app = appWith({ listRuns: () => errAsync({ type: "query_failed", op: "test", cause: new Error("down") }) });
        const response = await app.request("/api/v1/analyses/x/runs");
        expect(response.status).toBe(500);
        expect(await jsonBody(response)).toMatchObject({ error: "internal_error" });
    });

    test("503 `unavailable` while the runtime boots", async () => {
        const starting: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
        const app = appWith({}, { state: () => starting, runtime: () => null, start: () => Promise.resolve() });
        const response = await app.request("/api/v1/analyses/x/runs");
        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
    });
});

describe("GET {A}/run/:runId", () => {
    test("the run with its steps, the plan names of the steps, and the usage of each step", async () => {
        const analysisId = seedAnalysis();
        seedUsage(analysisId, { runId: "r1", stepId: "T1S1" }, 7);
        seedUsage(analysisId, { runId: "r1" }, 3);
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId, planId: "p1" })),
            listSteps: () =>
                okAsync([stepRow({ runId: "r1", stepId: "T1S1" }), stepRow({ runId: "r1", stepId: "T1S2", status: "blocked", blockedReason: "no data" })]),
            loadPlan: () => okAsync({ title: "Plan", steps: [{ id: "T1S1", name: "Align reads" }, { id: "T1S2" }] }),
        });
        const detail = runDetailBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/run/r1`)));

        expect(detail).toMatchObject({ runId: "r1", planTitle: "Plan", usage: { calls: 2, inputTokens: 10 }, unattributedUsage: { calls: 1, inputTokens: 3 } });
        expect(detail.personMessages).toEqual([]);
        const stepList: unknown = detail.steps;
        expect(stepList).toEqual([
            objectContaining({ stepId: "T1S1", name: "Align reads", status: "completed", usage: { calls: 1, inputTokens: 7 } }),
            objectContaining({ stepId: "T1S2", status: "blocked", blockedReason: "no data" }),
        ]);
        expect(detail.steps[1]).not.toHaveProperty("name");
        expect(detail.steps[1]).not.toHaveProperty("usage");
    });

    test("the run carries the marks of the messages of persons to it", async () => {
        const analysisId = seedAnalysis();
        const marks = [
            { messageId: "m1", userId: "u1", at: "2026-12-24T14:05:00.000Z" },
            { messageId: "m2", userId: "u2", at: "2026-12-24T14:07:00.000Z" },
        ];
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            listSteps: () => okAsync([]),
            personMessagesOf: (_runtime, runId) => Promise.resolve(runId === "r1" ? marks : []),
        });

        const detail = runDetailBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/run/r1`)));

        expect(detail.personMessages).toEqual(marks);
    });

    test("500 `internal_error` when the read of the messages of persons fails", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            listSteps: () => okAsync([]),
            personMessagesOf: () => Promise.reject(new Error("the read of the marks failed")),
        });

        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1`);

        expect(response.status).toBe(500);
        expect(await jsonBody(response)).toMatchObject({ error: "internal_error" });
    });

    test("the run carries its artifact count, from a read of the one run", async () => {
        const analysisId = seedAnalysis();
        const reads: string[][] = [];
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            listSteps: () => okAsync([]),
            countArtifacts: (_pool, _id, runIds) => {
                reads.push([...runIds]);
                return okAsync([{ runId: "r1", count: 4, results: 1 }]);
            },
        });
        const detail = runDetailBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/run/r1`)));

        expect([detail.artifactCount, detail.resultCount]).toEqual([4, 1]);
        expect(reads).toEqual([["r1"]]);
    });

    test("the run counts its steps from the step rows of the response, with no count read", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            listSteps: () =>
                okAsync([
                    stepRow({ runId: "r1", stepId: "s1", status: "completed" }),
                    stepRow({ runId: "r1", stepId: "s2", status: "running" }),
                    stepRow({ runId: "r1", stepId: "s3", status: "pending" }),
                    stepRow({ runId: "r1", stepId: "synthesis", status: "pending" }),
                ]),
            countSteps: failing("countSteps"),
        });
        const detail = runDetailBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/run/r1`)));

        expect([detail.doneSteps, detail.runningSteps, detail.totalSteps]).toEqual([1, 1, 4]);
        expect(detail.steps.map((step) => step.status)).toEqual(["completed", "running", "pending", "pending"]);
    });

    describe("the plan graph", () => {
        function detailApp(analysisId: string, plan: () => ReturnType<RunRoutesOpts<Runtime>["loadPlan"]>, planLoads: string[] = []): Hono<ServerEnv<Runtime>> {
            return appWith({
                getRun: () => okAsync(runRow({ runId: "r1", analysisId, planId: "p1" })),
                listSteps: () => okAsync([stepRow({ runId: "r1", stepId: "T1S1" }), stepRow({ runId: "r1", stepId: "T1S2" })]),
                loadPlan: (_pool, planId) => {
                    planLoads.push(planId);
                    return plan();
                },
            });
        }

        test("gives each plan step with its agent, its dependencies, and its level, and a step that did not start", async () => {
            const analysisId = seedAnalysis();
            const planLoads: string[] = [];
            const document = planDocument([
                ["T1S1", []],
                ["T1S2", ["T1S1"]],
                ["T1S3", ["T1S2"]],
            ]);
            const app = detailApp(analysisId, () => okAsync(document), planLoads);
            const detail = runDetailBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/run/r1`)));

            expect(detail.planId).toBe("p1");
            expect(detail.plan).toEqual({
                planId: "p1",
                steps: [
                    { id: "T1S1", name: "Name of T1S1", agent: "rna-seq", dependsOn: [], level: 0 },
                    { id: "T1S2", name: "Name of T1S2", agent: "rna-seq", dependsOn: ["T1S1"], level: 1 },
                    { id: "T1S3", name: "Name of T1S3", agent: "rna-seq", dependsOn: ["T1S2"], level: 2 },
                ],
            });
            expect(detail.steps.map((step) => step.stepId)).toEqual(["T1S1", "T1S2"]);
            expect(planLoads).toEqual(["p1"]);
        });

        test("is null for a run with no plan, and the plan is not read", async () => {
            const analysisId = seedAnalysis();
            const planLoads: string[] = [];
            const app = appWith({
                getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
                listSteps: () => okAsync([]),
                loadPlan: (_pool, planId) => {
                    planLoads.push(planId);
                    return okAsync(null);
                },
            });
            const detail = runDetailBody.parse(await jsonBody(app.request(`/api/v1/analyses/${analysisId}/run/r1`)));

            expect(detail.planId).toBeNull();
            expect(detail.plan).toBeNull();
            expect(planLoads).toEqual([]);
        });

        test("is null with a 200 when the plan is gone", async () => {
            const analysisId = seedAnalysis();
            const response = await detailApp(analysisId, () => okAsync(null)).request(`/api/v1/analyses/${analysisId}/run/r1`);

            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toMatchObject({ planId: "p1", plan: null });
        });

        test("is null with a 200 when the plan read fails", async () => {
            const analysisId = seedAnalysis();
            const response = await detailApp(analysisId, () => errAsync({ type: "query_failed", op: "test", cause: new Error("down") })).request(
                `/api/v1/analyses/${analysisId}/run/r1`,
            );

            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toMatchObject({ planId: "p1", plan: null });
        });

        test("is null for a plan with a cycle, and for a document that is not a plan", async () => {
            const analysisId = seedAnalysis();
            const cycle = planDocument([
                ["T1S1", ["T1S2"]],
                ["T1S2", ["T1S1"]],
            ]);
            for (const document of [cycle, { title: "no steps" }]) {
                const detail = runDetailBody.parse(
                    await jsonBody(detailApp(analysisId, () => okAsync(document)).request(`/api/v1/analyses/${analysisId}/run/r1`)),
                );
                expect(detail.plan).toBeNull();
            }
        });
    });

    test("404 `not_found` for a run of a different analysis, and for an unknown run", async () => {
        const foreign = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "other" })) });
        const response = await foreign.request("/api/v1/analyses/mine/run/r1");
        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toEqual({ error: "not_found", message: "This analysis has no run r1." });

        const unknown = appWith({ getRun: () => okAsync(null) });
        expect((await unknown.request("/api/v1/analyses/mine/run/r1")).status).toBe(404);
    });
});

describe("GET {A}/plans/:planId", () => {
    type Reads = { record: Array<[string, string]>; runIds: Array<[string, string, number]> };

    function planApp(record: PlanRecord | null, runIds: string[], boot: ServerBoot<Runtime> = readyBoot): { app: Hono<ServerEnv<Runtime>>; reads: Reads } {
        const reads: Reads = { record: [], runIds: [] };
        const app = appWith(
            {
                loadPlanRecord: (_pool, planId, analysisId) => {
                    reads.record.push([planId, analysisId]);
                    return okAsync(record);
                },
                listPlanRunIds: (_pool, analysisId, planId, limit) => {
                    reads.runIds.push([analysisId, planId, limit]);
                    return okAsync(runIds.slice(0, limit));
                },
            },
            boot,
        );
        return { app, reads };
    }

    async function planOf(app: Hono<ServerEnv<Runtime>>, planId = "pln-0000000a"): Promise<z.infer<typeof planViewBody>> {
        return planViewBody.parse(await jsonBody(app.request(`/api/v1/analyses/a1/plans/${planId}`)));
    }

    test("a revised plan names the newer plan, with the card and the runs, in two reads", async () => {
        const { app, reads } = planApp(planRecord({ supersededBy: "pln-0000000b" }), ["r2", "r1"]);
        const view = await planOf(app);

        expect(view).toMatchObject({ parentPlanId: null, supersededBy: "pln-0000000b", runIds: ["r2", "r1"], hasMoreRuns: false });
        expect(view.plan).toMatchObject({ type: "data-plan", planId: "pln-0000000a", title: "Liver DE" });
        expect(view.plan).not.toHaveProperty("parentPlanId");
        expect(reads.record).toEqual([["pln-0000000a", "a1"]]);
        expect(reads.runIds).toEqual([["a1", "pln-0000000a", 101]]);
    });

    test("a revision names its parent at the top level and in the part", async () => {
        const { app } = planApp(planRecord({ planId: "pln-0000000b", parentPlanId: "pln-0000000a" }), []);
        const view = await planOf(app, "pln-0000000b");

        expect(view.parentPlanId).toBe("pln-0000000a");
        expect(view.plan?.parentPlanId).toBe("pln-0000000a");
        expect(view).toMatchObject({ supersededBy: null, runIds: [], hasMoreRuns: false });
    });

    test("100 runs give no more, and 101 runs give the newest 100 and a flag", async () => {
        const ids = Array.from({ length: 101 }, (_, i) => `r${i}`);

        const exact = await planOf(planApp(planRecord(), ids.slice(0, 100)).app);
        expect(exact.runIds).toHaveLength(100);
        expect(exact.hasMoreRuns).toBe(false);

        const over = await planOf(planApp(planRecord(), ids).app);
        expect(over.runIds).toEqual(ids.slice(0, 100));
        expect(over.hasMoreRuns).toBe(true);
    });

    test("a plan whose document does not parse gives 200 with its lineage and its runs, and no part", async () => {
        const { app } = planApp(planRecord({ plan: { steps: "no" }, parentPlanId: "pln-0000000z", supersededBy: "pln-0000000b" }), ["r1"]);
        const response = await app.request("/api/v1/analyses/a1/plans/pln-0000000a");

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            plan: null,
            parentPlanId: "pln-0000000z",
            supersededBy: "pln-0000000b",
            runIds: ["r1"],
            hasMoreRuns: false,
        });
    });

    test("404 `not_found` for an unknown plan and for a plan of a different analysis", async () => {
        const { app } = planApp(null, []);
        const response = await app.request("/api/v1/analyses/a1/plans/pln-0000000a");

        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toEqual({ error: "not_found", message: "This analysis has no plan pln-0000000a." });
    });

    test("500 `internal_error` when either read fails", async () => {
        const down = errAsync<never, DbError>({ type: "query_failed", op: "test", cause: new Error("down") });
        const recordFails = appWith({ loadPlanRecord: () => down, listPlanRunIds: () => okAsync([]) });
        const runsFail = appWith({ loadPlanRecord: () => okAsync(planRecord()), listPlanRunIds: () => down });

        for (const app of [recordFails, runsFail]) {
            const response = await app.request("/api/v1/analyses/a1/plans/pln-0000000a");
            expect(response.status).toBe(500);
            expect(await jsonBody(response)).toMatchObject({ error: "internal_error" });
        }
    });

    test("503 `unavailable` while the runtime boots, with no read", async () => {
        const starting: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
        const { app, reads } = planApp(planRecord(), [], { state: () => starting, runtime: () => null, start: () => Promise.resolve() });
        const response = await app.request("/api/v1/analyses/a1/plans/pln-0000000a");

        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
        expect(reads).toEqual({ record: [], runIds: [] });
    });
});

describe("GET {A}/plans", () => {
    type Read = { analysisId: string; limit: number; offset: number };

    function entry(overrides: Partial<PlanPageEntry> = {}): PlanPageEntry {
        return {
            planId: "pln-0000000a",
            createdAt: "2026-10-01T00:00:00.000Z",
            title: "Liver DE",
            parentPlanId: null,
            supersededBy: null,
            newestRunId: null,
            ...overrides,
        };
    }

    /** The routes over a plan read that records its arguments and gives `page`. */
    function planList(page: PlanPage, boot: ServerBoot<Runtime> = readyBoot): { app: Hono<ServerEnv<Runtime>>; reads: Read[] } {
        const reads: Read[] = [];
        const app = appWith(
            {
                listPlans: (_pool, analysisId, query) => {
                    reads.push({ analysisId, ...query });
                    return okAsync(page);
                },
            },
            boot,
        );
        return { app, reads };
    }

    async function listOf(app: Hono<ServerEnv<Runtime>>, query = ""): Promise<z.infer<typeof planListBody>> {
        return planListBody.parse(await jsonBody(app.request(`/api/v1/analyses/a1/plans${query}`)));
    }

    const newer = entry({ planId: "pln-0000000b", createdAt: "2026-10-02T00:00:00.000Z", parentPlanId: "pln-0000000a", newestRunId: "r2" });
    const older = entry({ supersededBy: "pln-0000000b" });

    test("the latest plan is the first item of the first page, and the page says that more follow", async () => {
        const { app } = planList({ entries: [newer], total: 2 });
        const list = await listOf(app, "?perPage=1");

        expect(list).toEqual({
            plans: [
                {
                    planId: "pln-0000000b",
                    createdAt: "2026-10-02T00:00:00.000Z",
                    title: "Liver DE",
                    parentPlanId: "pln-0000000a",
                    supersededBy: null,
                    newestRunId: "r2",
                },
            ],
            total: 2,
            page: 0,
            perPage: 1,
            hasMore: true,
        });
    });

    test("an older plan carries its superseded mark, and the last page has no more", async () => {
        const { app } = planList({ entries: [older], total: 2 });
        const list = await listOf(app, "?page=1&perPage=1");

        expect(list.plans).toEqual([entry({ supersededBy: "pln-0000000b" })]);
        expect(list).toMatchObject({ total: 2, page: 1, hasMore: false });
    });

    test("the newest run id and its absence ride the items", async () => {
        const { app } = planList({ entries: [entry({ planId: "p1", newestRunId: "r2" }), entry({ planId: "p2", newestRunId: null })], total: 2 });
        const list = await listOf(app);

        expect(list.plans.map((plan) => plan.newestRunId)).toEqual(["r2", null]);
    });

    test("the title is trimmed, and a title with no text is null", async () => {
        const titles = ["  Liver DE  ", null, "", "   "];
        const { app } = planList({ entries: titles.map((title, i) => entry({ planId: `p${i}`, title })), total: 4 });
        const list = await listOf(app);

        expect(list.plans.map((plan) => plan.title)).toEqual(["Liver DE", null, null, null]);
    });

    test("an analysis with no plan gives an empty page", async () => {
        const { app } = planList({ entries: [], total: 0 });

        expect(await listOf(app)).toEqual({ plans: [], total: 0, page: 0, perPage: 100, hasMore: false });
    });

    test("sends one read with the limit and the offset of the page", async () => {
        const { app, reads } = planList({ entries: [], total: 0 });

        await listOf(app, "?page=2&perPage=50");

        expect(reads).toEqual([{ analysisId: "a1", limit: 50, offset: 100 }]);
    });

    test("500 `internal_error` when the read fails", async () => {
        const app = appWith({ listPlans: () => errAsync({ type: "query_failed", op: "test", cause: new Error("down") }) });
        const response = await app.request("/api/v1/analyses/a1/plans");

        expect(response.status).toBe(500);
        expect(await jsonBody(response)).toMatchObject({ error: "internal_error" });
    });

    test("503 `unavailable` while the runtime boots, with no read", async () => {
        const starting: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
        const { app, reads } = planList({ entries: [], total: 0 }, { state: () => starting, runtime: () => null, start: () => Promise.resolve() });
        const response = await app.request("/api/v1/analyses/a1/plans");

        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
        expect(reads).toEqual([]);
    });
});

describe("GET {A}/run/:runId/methods", () => {
    const methods = {
        grounding: "grounded" as const,
        templates: [{ id: "tpl-qc-eda", version: "1.4.0", label: "QC", method: { id: "M-0001", label: "VST and PCA" }, script: "work/qc.R" }],
        claims: [{ id: "R-0028@d560", title: "Use the QL F-test", strength: "consensus" }],
        sources: [{ doi: "10.1093/bioinformatics/btw014", title: "edgeR QL", year: 2016 }],
    };

    test("gives the methods of each step, and sends the plan of the run and the selected steps to the read", async () => {
        const analysisId = seedAnalysis();
        const reads: unknown[] = [];
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId, planId: "pln-0000000a" })),
            readMethods: ({ pool: _pool, ...args }) => {
                reads.push(args);
                return Promise.resolve(ok([{ stepId: "T1S1", methods, sources: methods.sources }]));
            },
        });

        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1/methods?stepId=T1S1&stepId=T1S2`);

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ steps: [{ stepId: "T1S1", methods }] });
        expect(reads).toEqual([{ analysisId, runId: "r1", planId: "pln-0000000a", stepIds: ["T1S1", "T1S2"] }]);
    });

    test("404 `not_found` for a run of a different analysis, with no read of the methods", async () => {
        const app = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "a2" })), readMethods: failing("readMethods") });

        const response = await app.request(`/api/v1/analyses/${seedAnalysis()}/run/r1/methods`);

        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toMatchObject({ error: "not_found" });
    });
});

describe("POST {A}/run/:runId/asks/:askId/answer", () => {
    const path = (analysisId: string): string => `/api/v1/analyses/${analysisId}/run/r1/asks/ask-1/answer`;
    const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    test("gives the answer of the person to the run agent, and 409 `conflict` for a second answer", async () => {
        const analysisId = seedAnalysis();
        const replies: unknown[] = [];
        let answered = false;
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            answerRunAsk: (_runtime, input) => {
                replies.push(input);
                const outcome = answered ? { kind: "already_answered" as const } : { kind: "applied" as const, text: "Human" };
                answered = true;
                return Promise.resolve(outcome);
            },
        });

        const first = await app.request(path(analysisId), post({ kind: "option", id: "a" }));
        const second = await app.request(path(analysisId), post({ kind: "answer", text: "Mouse." }));

        expect(first.status).toBe(200);
        expect(await jsonBody(first)).toEqual({ kind: "applied", text: "Human" });
        expect(second.status).toBe(409);
        expect(await jsonBody(second)).toMatchObject({ error: "conflict" });
        // The session of the person carries the project of the analysis now, thus the harness checks the launcher.
        const session = {
            identity: { user: "local", org: "local" },
            scope: { kind: "analysis", analysisId, projectId: "p1" },
            provenance: { agentId: "run-ask-answer", callPath: ["run-ask-answer"] },
            auth: anyOf(Object),
        };
        expect(replies).toEqual([
            { session, runId: "r1", askId: "ask-1", reply: { kind: "option", id: "a" } },
            { session, runId: "r1", askId: "ask-1", reply: { kind: "answer", text: "Mouse." } },
        ]);
    });

    test("403 `forbidden` when the person did not launch the run", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            answerRunAsk: () => Promise.resolve({ kind: "refused" as const }),
        });

        const response = await app.request(path(analysisId), post({ kind: "fallback" }));

        expect(response.status).toBe(403);
        expect(await jsonBody(response)).toEqual({ error: "forbidden", message: "Only the person who started the run answers its asks." });
    });

    test("400 for an option that the ask lacks, and for a body of no known kind", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            answerRunAsk: () => Promise.resolve({ kind: "invalid" as const, error: "The ask has no option z." }),
        });

        const invalid = await app.request(path(analysisId), post({ kind: "option", id: "z" }));
        const unknown = await app.request(path(analysisId), post({ kind: "approve" }));

        expect(invalid.status).toBe(400);
        expect(await jsonBody(invalid)).toMatchObject({ error: "validation_error", message: "The ask has no option z." });
        expect(unknown.status).toBe(400);
        expect(await jsonBody(unknown)).toMatchObject({ error: "validation_error" });
    });

    test("404 `not_found` for a run of a different analysis, with no answer", async () => {
        const app = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "a2" })), answerRunAsk: failing("answerRunAsk") });

        const response = await app.request(path(seedAnalysis()), post({ kind: "fallback" }));

        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toMatchObject({ error: "not_found" });
    });
});

describe("GET {A}/run/:runId/decisions", () => {
    const decision = {
        seq: 1,
        runId: "r1",
        kind: "step_ask" as const,
        stepId: "T1S2",
        actor: "step" as const,
        latitude: "fixed" as const,
        detail: { question: "Which column holds the batch?" },
        at: "2026-12-01T10:00:00.000Z",
    };

    test("gives the decisions of the run in their order", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            decisionsOf: (_runtime, runId) =>
                Promise.resolve(runId === "r1" ? [decision, { ...decision, seq: 2, kind: "step_ask_answered", actor: "run-agent" }] : []),
        });

        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1/decisions`);

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ decisions: [decision, { ...decision, seq: 2, kind: "step_ask_answered", actor: "run-agent" }] });
    });

    test("404 `not_found` for a run of a different analysis, with no read of the decisions", async () => {
        const app = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "a2" })), decisionsOf: failing("decisionsOf") });

        const response = await app.request(`/api/v1/analyses/${seedAnalysis()}/run/r1/decisions`);

        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toMatchObject({ error: "not_found" });
    });
});

describe("GET {A}/run/:runId/synthesis", () => {
    const part = {
        type: "data-run-synthesis" as const,
        id: "synthesis-r1",
        runId: "r1",
        findings: [
            {
                stepId: "A",
                title: "Upregulation of FOXP3",
                description: "FOXP3 is upregulated.",
                verdict: "supported" as const,
                confidence: "high" as const,
                confirmation: "FDR=0.001 in DE table",
                references: [{ pmid: "12345678", citation: "Smith 2020", concordance: "supports" as const }],
                files: ["runs/r1/A/de.tsv"],
                deliverables: ["runs/r1/A/volcano.png"],
            },
        ],
        limitations: [],
    };

    test("a produced synthesis gives the status and the part with the references", async () => {
        const analysisId = seedAnalysis();
        const reads: string[][] = [];
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId, synthesisStatus: "produced" })),
            readSynthesis: (id, runId) => {
                reads.push([id, runId]);
                return Promise.resolve(part);
            },
        });
        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1/synthesis`);
        const view = await jsonBody(response);

        expect(response.status).toBe(200);
        expect(view).toEqual({ status: "produced", reason: null, synthesis: part });
        expect(view).toHaveProperty(["synthesis", "findings", 0, "references", "length"], 1);
        expect(reads).toEqual([[analysisId, "r1"]]);
    });

    test.each([
        ["skipped_blocker", "the data is not there"],
        ["skipped_no_summaries", "no step summaries"],
        ["failed", "the model refused"],
        [null, null],
    ] as const)("the outcome %s gives its reason and no part, and no record is read", async (status, reason) => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId, synthesisStatus: status, synthesisReason: reason })),
            readSynthesis: failing("readSynthesis"),
        });
        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1/synthesis`);

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ status, reason, synthesis: null });
    });

    test("a produced outcome whose record is gone gives 200 with a null synthesis", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId, synthesisStatus: "produced" })),
            readSynthesis: () => Promise.resolve(null),
        });
        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1/synthesis`);

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ status: "produced", reason: null, synthesis: null });
    });

    test("a retry joins the read in flight, and a request after its end reads again", async () => {
        const analysisId = seedAnalysis();
        let reads = 0;
        let release: (value: typeof part) => void = () => undefined;
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId, synthesisStatus: "produced" })),
            readSynthesis: () => {
                reads += 1;
                return new Promise((resolve) => {
                    release = resolve;
                });
            },
        });
        const url = `/api/v1/analyses/${analysisId}/run/r1/synthesis`;
        const first = app.request(url);
        await Promise.sleep(10);
        const retries = [app.request(url), app.request(url)];
        await Promise.sleep(10);
        expect(reads).toBe(1);
        release(part);
        for (const response of await Promise.all([first, ...retries])) {
            expect(await jsonBody(response)).toEqual({ status: "produced", reason: null, synthesis: part });
        }
        const later = app.request(url);
        await Promise.sleep(10);
        expect(reads).toBe(2);
        release(part);
        expect((await later).status).toBe(200);
    });

    test("404 `not_found` for a run of a different analysis, and for an unknown run", async () => {
        const foreign = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "a2" })) });
        const response = await foreign.request("/api/v1/analyses/a1/run/r1/synthesis");
        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toEqual({ error: "not_found", message: "This analysis has no run r1." });

        const unknown = appWith({ getRun: () => okAsync(null) });
        expect((await unknown.request("/api/v1/analyses/a1/run/r1/synthesis")).status).toBe(404);
    });

    test("500 `internal_error` when the run row cannot be read", async () => {
        const app = appWith({ getRun: () => errAsync({ type: "query_failed", op: "test", cause: "down" }) });
        const response = await app.request("/api/v1/analyses/a1/run/r1/synthesis");
        expect(response.status).toBe(500);
        expect(await jsonBody(response)).toMatchObject({ error: "internal_error" });
    });

    test("503 `unavailable` while the runtime boots", async () => {
        const starting: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
        const app = appWith({}, { state: () => starting, runtime: () => null, start: () => Promise.resolve() });
        const response = await app.request("/api/v1/analyses/x/run/r1/synthesis");
        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
    });

    describe("the default record read", () => {
        const homes: string[] = [];

        afterEach(() => {
            for (const home of homes) {
                chmodSync(home, 0o755);
                rmSync(home, { recursive: true, force: true });
            }
            homes.length = 0;
        });

        /** An analysis with a marker in a new folder, and a record under its workspace root. Returns the folder. */
        async function seedWithRecord(analysisId: string): Promise<string> {
            const home = mkdtempSync(join(tmpdir(), "inflexa-synthesis-route-"));
            homes.push(home);
            (await writeMarker(home, "A1"))._unsafeUnwrap();
            insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
            insertTestAnalysis({ id: analysisId, createdAt: 1, updatedAt: 1, name: asStr256("A"), slug: "a", anchorId: "A1", projectId: "p1" });
            const root = (await workspaceRootForAnalysisId(analysisId))._unsafeUnwrap();
            mkdirSync(join(root, "runs", "r1"), { recursive: true });
            const { type: _type, id: _id, ...stored } = part;
            writeFileSync(join(root, "runs", "r1", "synthesis.json"), JSON.stringify(stored));
            return home;
        }

        test("reads the record of the workspace folder", async () => {
            await seedWithRecord("ana-1");

            const read = await DEFAULT_RUN_ROUTES_OPTS.readSynthesis("ana-1", "r1");

            expect(read).toMatchObject({ type: "data-run-synthesis", id: "synthesis-r1", runId: "r1", limitations: [] });
            expect(read?.findings[0]?.references).toEqual(part.findings[0]?.references);
        });

        test.skipIf(process.getuid?.() === 0)("reads the record of a folder that is readable but not writable", async () => {
            const home = await seedWithRecord("ana-2");
            chmodSync(home, 0o555);
            // The premise: the write-oriented locator refuses this folder.
            expect((await workspaceRootForAnalysisId("ana-2")).isErr()).toBe(true);

            const read = await DEFAULT_RUN_ROUTES_OPTS.readSynthesis("ana-2", "r1");

            expect(read).toMatchObject({ id: "synthesis-r1" });
        });

        test("gives null for an analysis with no row, and for a folder with no workspace", async () => {
            expect(await DEFAULT_RUN_ROUTES_OPTS.readSynthesis("no-such-analysis", "r1")).toBeNull();

            const home = mkdtempSync(join(tmpdir(), "inflexa-synthesis-route-"));
            homes.push(home);
            (await writeMarker(home, "A2"))._unsafeUnwrap();
            insertAnchor({ id: "A2", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
            insertTestAnalysis({ id: "ana-3", createdAt: 1, updatedAt: 1, name: asStr256("B"), slug: "b", anchorId: "A2", projectId: "p1" });
            expect(await DEFAULT_RUN_ROUTES_OPTS.readSynthesis("ana-3", "r1")).toBeNull();
        });
    });
});

describe("GET {A}/run/:runId/stream", () => {
    test("a canceled run ends with the `data-run-failed` part of reason `canceled`, then the stream closes", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId, status: "canceled" })),
            // The harness reader itself. With no DBOS in this process its stream read fails and is contained,
            // thus the parent stream drains with no terminal part, and the row read decides the end.
            subscribeRun: (p, options) =>
                createRunEventStream({
                    pool: p,
                    readRun: () => okAsync({ status: "canceled", error: null }),
                    sleep: () => Promise.resolve(),
                }).subscribe(options),
        });
        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1/stream`);
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("text/event-stream");
        expect(await sseFrames(response)).toEqual([{ type: "data-run-failed", runId: "r1", error: "Run canceled", reason: "canceled" }]);
    });

    test("the parts of the run go out as frames, in order", async () => {
        const analysisId = seedAnalysis();
        const parts: ChatPart[] = [
            { type: "data-step-activity", id: "a", runId: "r1", stepId: "s1", phase: "executing", activity: "Running deseq2.R" },
            { type: "data-run-completed", runId: "r1" },
        ];
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId })),
            subscribeRun: async (_pool, options) => {
                for (const part of parts) await options.onPart(part);
            },
        });
        expect(await sseFrames(await app.request(`/api/v1/analyses/${analysisId}/run/r1/stream`))).toEqual(parts);
    });

    test("404 `not_found` for a run of a different analysis, with no subscription", async () => {
        const app = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "other" })) });
        const response = await app.request("/api/v1/analyses/mine/run/r1/stream");
        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toMatchObject({ error: "not_found" });
    });
});

describe("POST {A}/run/:runId/seen", () => {
    function activityOf(analysisId: string): number | undefined {
        const page = listAnalysisPage({ projectId: null, sort: "created", limit: 100, offset: 0 })._unsafeUnwrap();
        return page.items.find((item) => item.analysis.id === analysisId)?.lastActivityAt;
    }

    function seenAtOf(runId: string): number | undefined {
        return db()._unsafeUnwrap().query<{ seen_at: number }, [string]>("SELECT seen_at FROM run_seen_marks WHERE run_id = ?").get(runId)?.seen_at;
    }

    test("a terminal run gives 200 and a mark, and a second mark gives 200 with the first time kept", async () => {
        const analysisId = seedAnalysis();
        const activityBefore = activityOf(analysisId);
        const app = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId, status: "failed" })) });

        const first = await app.request(`/api/v1/analyses/${analysisId}/run/r1/seen`, { method: "POST" });
        expect(first.status).toBe(200);
        expect(await jsonBody(first)).toEqual({ seen: true });
        const seenAt = seenAtOf("r1");

        const second = await app.request(`/api/v1/analyses/${analysisId}/run/r1/seen`, { method: "POST" });
        expect(second.status).toBe(200);
        expect(await jsonBody(second)).toEqual({ seen: true });
        expect(listSeenRunIds(["r1"])._unsafeUnwrap()).toEqual(new Set(["r1"]));
        expect(seenAtOf("r1")).toBe(seenAt);
        expect(activityOf(analysisId)).toBe(activityBefore);
    });

    test("each terminal status gives 200", async () => {
        const analysisId = seedAnalysis();
        for (const status of ["completed", "partial", "failed", "canceled"] as const) {
            const app = appWith({ getRun: () => okAsync(runRow({ runId: `r-${status}`, analysisId, status })) });
            expect((await app.request(`/api/v1/analyses/${analysisId}/run/r-${status}/seen`, { method: "POST" })).status).toBe(200);
        }
        const ids = ["r-canceled", "r-completed", "r-failed", "r-partial"];
        expect(listSeenRunIds(ids)._unsafeUnwrap()).toEqual(new Set(ids));
    });

    test("a run that is not terminal gives 409 `conflict` and no mark", async () => {
        const analysisId = seedAnalysis();
        const app = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId, status: "running", completedAt: null })) });
        const response = await app.request(`/api/v1/analyses/${analysisId}/run/r1/seen`, { method: "POST" });
        expect(response.status).toBe(409);
        expect(await jsonBody(response)).toEqual({ error: "conflict", message: "The run has not ended." });
        expect(listSeenRunIds(["r1"])._unsafeUnwrap()).toEqual(new Set());
    });

    test("a run of a different analysis and an unknown run give 404 `not_found` and no mark", async () => {
        const analysisId = seedAnalysis();
        const other = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "elsewhere" })) });
        const foreign = await other.request(`/api/v1/analyses/${analysisId}/run/r1/seen`, { method: "POST" });
        expect(foreign.status).toBe(404);
        expect(await jsonBody(foreign)).toMatchObject({ error: "not_found" });

        const unknown = appWith({ getRun: () => okAsync(null) });
        const missing = await unknown.request(`/api/v1/analyses/${analysisId}/run/gone/seen`, { method: "POST" });
        expect(missing.status).toBe(404);
        expect(await jsonBody(missing)).toMatchObject({ error: "not_found" });
        expect(listSeenRunIds(["r1", "gone"])._unsafeUnwrap()).toEqual(new Set());
    });

    test("a failed ledger read gives 500 `internal_error`", async () => {
        const app = appWith({ getRun: () => errAsync({ type: "query_failed", op: "test", cause: "down" }) });
        const response = await app.request("/api/v1/analyses/a/run/r1/seen", { method: "POST" });
        expect(response.status).toBe(500);
        expect(await jsonBody(response)).toMatchObject({ error: "internal_error" });
    });

    test("the route waits for the runtime: 503 `unavailable` while the server boots", async () => {
        const starting: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
        const response = await appWith({}, { state: () => starting, runtime: () => null, start: () => Promise.resolve() }).request(
            "/api/v1/analyses/a/run/r1/seen",
            {
                method: "POST",
            },
        );
        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "unavailable" });
    });
});

describe("POST {A}/run/:runId/cancel", () => {
    const result: CancelRunResult = {
        runId: "r1",
        workflowId: "r1",
        outcome: "canceled",
        finalStatus: "canceled",
        converged: { steps: true, charge: true, mandate: true },
    };

    test("cancels with the local session of the analysis and its project, and gives the result", async () => {
        const mine = seedAnalysis();
        const sessions: unknown[] = [];
        const app = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId: mine, status: "running" })),
            cancelRun: (_runtime, _runId, session) => {
                sessions.push(session);
                return Promise.resolve(result);
            },
        });
        const response = await app.request(`/api/v1/analyses/${mine}/run/r1/cancel`, { method: "POST" });
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual(result);
        expect(sessions).toEqual([
            {
                identity: { user: "local", org: "local" },
                scope: { kind: "analysis", analysisId: mine, projectId: "p1" },
                provenance: { agentId: "run-cancel", callPath: ["run-cancel"] },
                auth: anything(),
            },
        ]);
    });

    test("scenario: The folder moved while a run waits on it: the person stops the run, and then the repair works", async () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-runs-moved-")));
        onTestFinished(() => rmSync(base, { recursive: true, force: true }));
        const [before, after] = [join(base, "before"), join(base, "after")];
        mkdirSync(before);
        (await writeMarker(before, "moved"))._unsafeUnwrap();
        insertAnchor({ id: "moved", createdAt: 1, updatedAt: 1, cachedPath: before, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a-moved", createdAt: 1, updatedAt: 1, name: asStr256("Moved"), slug: "moved", anchorId: "moved", projectId: "p1" });
        renameSync(before, after);
        let live = true;
        const runs = appWith({
            getRun: () => okAsync(runRow({ runId: "r1", analysisId: "a-moved", status: "running" })),
            cancelRun: () => {
                live = false;
                return Promise.resolve(result);
            },
        });
        const anchors = anchorRoutes(readyBoot, {
            busyReasons: () => Promise.resolve(live ? ["run"] : []),
            runningProfiles: () => Promise.resolve([]),
            purgeFor: failing("purgeFor"),
            provLog: { checkErase: failing("checkErase"), deleteAnalysis: failing("deleteAnalysis") },
            keepHistory: failing("keepHistory"),
            planTextCleanup: failing("planTextCleanup"),
            lockProjects,
            lookAt: failing("lookAt"),
        });
        const repair = (): Response | Promise<Response> =>
            anchors.request("/repair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: after }) });

        expect((await repair()).status).toBe(409);
        expect((await runs.request("/api/v1/analyses/a-moved/run/r1/cancel", { method: "POST" })).status).toBe(200);
        expect(await jsonBody(await repair())).toMatchObject({ outcome: "repaired", before, after });
    });

    test("404 `not_found` for a run of a different analysis, with no cancel", async () => {
        const app = appWith({ getRun: () => okAsync(runRow({ runId: "r1", analysisId: "other" })) });
        expect((await app.request("/api/v1/analyses/mine/run/r1/cancel", { method: "POST" })).status).toBe(404);
    });

    test("404 for a run that the canceler does not know, and 500 when the engine cancel fails", async () => {
        const mine = seedAnalysis();
        const getRun = (): ReturnType<RunRoutesOpts<Runtime>["getRun"]> => okAsync(runRow({ runId: "r1", analysisId: mine, status: "running" }));
        const unknown = appWith({ getRun, cancelRun: () => Promise.reject(new UnknownRunError("r1")) });
        expect((await unknown.request(`/api/v1/analyses/${mine}/run/r1/cancel`, { method: "POST" })).status).toBe(404);

        const engine = appWith({ getRun, cancelRun: () => Promise.reject(new Error("engine down")) });
        const response = await engine.request(`/api/v1/analyses/${mine}/run/r1/cancel`, { method: "POST" });
        expect(response.status).toBe(500);
        expect(await jsonBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
    });
});

describe("GET {A}/chat-context", () => {
    test("gives the agent of the conversation", async () => {
        const analysisId = seedAnalysis();
        const body = await jsonBody(appWith({}).request(`/api/v1/analyses/${analysisId}/chat-context`));
        expect(body).toEqual({ analysisId, agentId: "conversation-agent" });
    });

    test("starts the legacy move of the marked analyses of its project and a pass of its sources, and waits for neither", async () => {
        const analysisId = seedAnalysis();
        const moved: string[] = [];
        const passed: string[] = [];
        const app = appWith({
            moveLegacySiblings: (projectId) => moved.push(projectId),
            passSources: (projectId) => {
                passed.push(projectId);
                return new Promise(() => undefined);
            },
        });

        expect((await app.request(`/api/v1/analyses/${analysisId}/chat-context`)).status).toBe(200);
        expect(moved).toEqual(["p1"]);
        expect(passed).toEqual(["p1"]);
    });

    test("404 `not_found` for an analysis that does not exist", async () => {
        const response = await appWith({}).request("/api/v1/analyses/gone/chat-context");
        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toEqual({ error: "not_found", message: "No analysis gone." });
    });
});

describe("GET {A}/sandbox-readiness", () => {
    test("the machine verdict of the analysis", async () => {
        const analysisId = seedAnalysis();
        const verdict: SandboxReadiness = {
            image: { state: "absent", image: "ghcr.io/x/sandbox:1" },
            store: "installed",
            farm: { present: false, catalogPresent: true, failure: "the graph is unusable" },
        };
        const requested: string[] = [];
        const app = appWith({
            readiness: (id) => {
                requested.push(id);
                return Promise.resolve(verdict);
            },
        });
        const response = await app.request(`/api/v1/analyses/${analysisId}/sandbox-readiness`);
        expect(requested).toEqual([analysisId]);
        expect(await jsonBody(response)).toEqual(verdict);
    });

    test("needs no runtime", async () => {
        const app = appWith(
            {
                readiness: () =>
                    Promise.resolve({ image: { state: "present", image: "i" }, store: "local", farm: { present: true, catalogPresent: true, failure: null } }),
            },
            {
                state: () => ({ ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } }),
                runtime: () => null,
                start: () => Promise.resolve(),
            },
        );
        expect((await app.request("/api/v1/analyses/x/sandbox-readiness")).status).toBe(200);
    });
});

describe("POST {A}/farm/heal", () => {
    test("202 with the outcome of the heal", async () => {
        const app = appWith({ healFarm: (id) => Promise.resolve(id === "mine" ? { kind: "composed", packages: 12 } : { kind: "no_catalog" }) });
        const response = await app.request("/api/v1/analyses/mine/farm/heal", { method: "POST" });
        expect(response.status).toBe(202);
        expect(await jsonBody(response)).toEqual({ outcome: { kind: "composed", packages: 12 } });
    });
});

describe("POST {A}/plans/:planId/approve", () => {
    const planId = "pln-0000000a";
    const startedApproval: PlanApproval = {
        planId,
        runId: "r1",
        started: true,
        message: {
            id: "m1",
            role: "system",
            parts: [{ type: "data-plan-approval", planId, runId: "r1", approvedAt: "2026-10-13T10:00:00.000Z" }],
        },
    };

    beforeEach(() => {
        __resetTurnsForTest();
    });
    afterEach(() => {
        __resetTurnsForTest();
    });

    /** The route over a fake approval that records its inputs and gives `outcome`. */
    function approvalApp(
        outcome: () => ResultAsync<PlanApproval, ApprovePlanRefusal>,
        boot: ServerBoot<Runtime> = readyBoot,
    ): { app: Hono<ServerEnv<Runtime>>; inputs: ApprovePlanInput[] } {
        const inputs: ApprovePlanInput[] = [];
        const app = appWith(
            {
                approvePlan: (_runtime, input) => {
                    inputs.push(input);
                    return outcome();
                },
            },
            boot,
        );
        return { app, inputs };
    }

    function approve(app: Hono<ServerEnv<Runtime>>, analysisId: string, body: unknown = { threadId: "t1", newestRunId: null }): Response | Promise<Response> {
        return app.request(`/api/v1/analyses/${analysisId}/plans/${planId}/approve`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
    }

    function activityOf(analysisId: string): number | undefined {
        const page = listAnalysisPage({ projectId: null, sort: "created", limit: 100, offset: 0 })._unsafeUnwrap();
        return page.items.find((item) => item.analysis.id === analysisId)?.lastActivityAt;
    }

    test("a click on Approve gives 201 with the result, and the approval runs under the local identity and the analysis, thread, and plan of the request", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = approvalApp(() => okAsync(startedApproval));

        const response = await approve(app, analysisId);

        expect(response.status).toBe(201);
        expect(await jsonBody(response)).toEqual(startedApproval);
        expect(inputs).toHaveLength(1);
        expect(inputs[0]).toMatchObject({ analysisId, threadId: "t1", planId, newestRunId: null, identity: { user: "local", org: "local" } });
        expect(present(inputs[0]).auth).toBeDefined();
    });

    test("the approval starts the run under the lock of the project of the analysis (project-view)", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = approvalApp(() => okAsync(startedApproval));
        const release = await lockProjects(["p1"]);
        const response = Promise.resolve(approve(app, analysisId));
        for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(1);
        expect(inputs).toEqual([]);
        release();
        expect((await response).status).toBe(201);
        expect(inputs).toHaveLength(1);
    });

    test("an approval that started the run raises the activity of the analysis", async () => {
        const analysisId = seedAnalysis();
        const before = present(activityOf(analysisId));
        await Bun.sleep(5);

        expect((await approve(approvalApp(() => okAsync(startedApproval)).app, analysisId)).status).toBe(201);

        expect(present(activityOf(analysisId))).toBeGreaterThan(before);
    });

    test("a second click names the active run with started false and message null, and changes no activity", async () => {
        const analysisId = seedAnalysis();
        const before = activityOf(analysisId);
        const active: PlanApproval = { planId, runId: "r1", started: false, message: null };
        const { app, inputs } = approvalApp(() => okAsync(active));

        const response = await approve(app, analysisId, { threadId: "t1", newestRunId: "r1" });

        expect(response.status).toBe(201);
        expect(await jsonBody(response)).toEqual(active);
        expect(inputs.map((input) => input.newestRunId)).toEqual(["r1"]);
        expect(activityOf(analysisId)).toBe(before);
    });

    test("the approval receives the newest run id of the body, for a run id and for null", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = approvalApp(() => okAsync(startedApproval));

        expect((await approve(app, analysisId, { threadId: "t1", newestRunId: "r1" })).status).toBe(201);
        expect((await approve(app, analysisId, { threadId: "t1", newestRunId: null })).status).toBe(201);

        expect(inputs.map((input) => input.newestRunId)).toEqual(["r1", null]);
    });

    test("a stale view gives 201 with the newest run, started false, and message null, and changes no activity", async () => {
        const analysisId = seedAnalysis();
        const before = activityOf(analysisId);
        const stale: PlanApproval = { planId, runId: "r1", started: false, message: null };

        const response = await approve(approvalApp(() => okAsync(stale)).app, analysisId, { threadId: "t1", newestRunId: null });

        expect(response.status).toBe(201);
        expect(await jsonBody(response)).toEqual(stale);
        expect(activityOf(analysisId)).toBe(before);
    });

    test("a running turn on the thread gives 409 `busy` with the reason, and the approval does not run", async () => {
        const analysisId = seedAnalysis();
        startTurn({ turnId: "turn-1", threadId: "t1", analysisId }, new Date(), new AbortController());
        const { app, inputs } = approvalApp(() => okAsync(startedApproval));

        const response = await approve(app, analysisId);

        expect(response.status).toBe(409);
        expect(await jsonBody(response)).toEqual({
            error: "busy",
            message: "Cannot approve a plan while a chat turn is running or paused.",
            details: { reasons: ["chat_turn"] },
        });
        expect(inputs).toEqual([]);
    });

    test("a running turn on a different thread does not hold the approval", async () => {
        const analysisId = seedAnalysis();
        startTurn({ turnId: "turn-1", threadId: "t-other", analysisId }, new Date(), new AbortController());

        expect((await approve(approvalApp(() => okAsync(startedApproval)).app, analysisId)).status).toBe(201);
    });

    test("an unknown thread, an unknown plan, and an unknown run give 404 `not_found`", async () => {
        const analysisId = seedAnalysis();

        const thread = await approve(approvalApp(() => errAsync({ type: "thread_not_found" })).app, analysisId);
        const plan = await approve(approvalApp(() => errAsync({ type: "plan_not_found", planId })).app, analysisId);
        const run = await approve(approvalApp(() => errAsync({ type: "run_not_found", runId: "r9" })).app, analysisId, { threadId: "t1", newestRunId: "r9" });

        expect(thread.status).toBe(404);
        expect(await jsonBody(thread)).toEqual({ error: "not_found", message: "Thread not found." });
        expect(plan.status).toBe(404);
        expect(await jsonBody(plan)).toEqual({ error: "not_found", message: `This analysis has no plan ${planId}.` });
        expect(run.status).toBe(404);
        expect(await jsonBody(run)).toEqual({ error: "not_found", message: `Plan ${planId} has no run r9.` });
    });

    test("an approval that throws gives 500 and releases the lock of the project", async () => {
        const analysisId = seedAnalysis();
        const { app } = approvalApp(() => {
            throw new Error("the engine is gone");
        });
        const response = await approve(app, analysisId);
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain("the engine is gone");
        (await lockProjects(["p1"]))();
    });

    test("each refusal of the plan and of the launch gives 409 `conflict` with its reason and data", async () => {
        const analysisId = seedAnalysis();
        const cases: Array<[ApprovePlanRefusal, string, unknown]> = [
            [
                { type: "superseded", supersededBy: "pln-0000000b" },
                `Plan ${planId} was replaced by plan pln-0000000b.`,
                { reason: "superseded", supersededBy: "pln-0000000b" },
            ],
            [
                { type: "plan_invalid", planId, malformed: false, errors: ["Step a has no agent"] },
                `Plan ${planId} is not valid.`,
                { reason: "plan_invalid", errors: ["Step a has no agent"] },
            ],
            [
                { type: "packages_missing", missing: ["scanpy"], collisions: ["xgboost"] },
                "The packages of the plan cannot link.",
                { reason: "packages_missing", missing: ["scanpy"], collisions: ["xgboost"] },
            ],
            [
                { type: "packages_missing", missing: [], collisions: [], unavailable: "the farm is locked" },
                "The packages of the plan cannot link.",
                { reason: "packages_missing", missing: [], collisions: [], unavailable: "the farm is locked" },
            ],
            [
                { type: "agent_unavailable", planId, steps: [{ stepId: "s1", agentId: "lims-analyst" }] },
                `Plan ${planId} names an agent that is not available.`,
                { reason: "agent_unavailable", steps: [{ stepId: "s1", agentId: "lims-analyst" }] },
            ],
            [
                { type: "not_authorized", kind: "failed", transient: false, reason: "mint refused" },
                "The run was not authorized: mint refused",
                { reason: "not_authorized", kind: "failed", transient: false },
            ],
            [
                { type: "not_authorized", kind: "failed", transient: true, reason: "identity_unavailable" },
                "The run was not authorized: identity_unavailable",
                { reason: "not_authorized", kind: "failed", transient: true },
            ],
            [
                { type: "not_authorized", kind: "credential", reason: "credential_expired" },
                "The run was not authorized: credential_expired",
                { reason: "not_authorized", kind: "credential" },
            ],
            [{ type: "suspended", reason: "no_funds" }, "The analysis is suspended: no_funds", { reason: "suspended" }],
        ];

        for (const [refusal, message, details] of cases) {
            const response = await approve(approvalApp(() => errAsync(refusal)).app, analysisId);

            expect(response.status).toBe(409);
            expect(await jsonBody(response)).toEqual({ error: "conflict", message, details });
        }
    });

    test("a failed store and a failed start give 500 `internal_error` with no cause in the body", async () => {
        const analysisId = seedAnalysis();
        const refusals: ApprovePlanRefusal[] = [
            { type: "store_failed", cause: { type: "query_failed", op: "plans.loadPlan", cause: new Error("secret store detail") } },
            { type: "launch_failed", cause: new Error("secret launch detail") },
        ];

        for (const refusal of refusals) {
            const response = await approve(approvalApp(() => errAsync(refusal)).app, analysisId);

            expect(response.status).toBe(500);
            const text = await response.text();
            expect(parsedJson(text, z.json())).toMatchObject({ error: "internal_error" });
            expect(text).not.toContain("secret");
        }
    });

    test("a body with no thread id, an empty thread id, no newest run id, an empty one, a number, and a body that is not JSON give 400, and the approval does not run", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = approvalApp(() => okAsync(startedApproval));

        for (const body of [
            {},
            { threadId: "" },
            { threadId: "../t1", newestRunId: null },
            { threadId: "t 1", newestRunId: null },
            { threadId: "t\u0000", newestRunId: null },
            { threadId: 7 },
            { threadId: "t1" },
            { threadId: "t1", newestRunId: "" },
            { threadId: "t1", newestRunId: 7 },
        ]) {
            const response = await approve(app, analysisId, body);
            expect(response.status).toBe(400);
            expect(await jsonBody(response)).toMatchObject({ error: "validation_error" });
        }
        const notJson = await app.request(`/api/v1/analyses/${analysisId}/plans/${planId}/approve`, { method: "POST", body: "not json" });
        expect(notJson.status).toBe(400);
        expect(await jsonBody(notJson)).toMatchObject({ error: "invalid_json" });
        expect(inputs).toEqual([]);
    });

    test("a stopping server gives 503 `draining` before it reads the body, and no run starts", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = approvalApp(() => okAsync(startedApproval));
        refuseNewTurns();

        const response = await app.request(`/api/v1/analyses/${analysisId}/plans/${planId}/approve`, { method: "POST" });

        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "draining" });
        expect(inputs).toEqual([]);
    });

    test("503 `unavailable` while the runtime boots, and the approval does not run", async () => {
        const starting: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
        const { app, inputs } = approvalApp(() => okAsync(startedApproval), { state: () => starting, runtime: () => null, start: () => Promise.resolve() });

        const response = await approve(app, "a1");

        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
        expect(inputs).toEqual([]);
    });

    test("an approval for an older chat of the analysis gives 404, and starts no run", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = approvalApp(() => okAsync(startedApproval));

        const response = await approve(app, analysisId, { threadId: "older", newestRunId: null });

        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toMatchObject({ error: "not_found", message: "Thread not found." });
        expect(inputs).toEqual([]);
    });

    test("the default binding calls the approval of the runtime", async () => {
        const analysisId = seedAnalysis();
        const calls: ApprovePlanInput[] = [];
        const bound = {
            approvePlan: (input: ApprovePlanInput) => {
                calls.push(input);
                return okAsync(startedApproval);
            },
        };

        const result = await DEFAULT_RUN_ROUTES_OPTS.approvePlan(bound, {
            analysisId,
            projectId: "p1",
            threadId: "t1",
            planId,
            newestRunId: null,
            identity: { user: "local", org: "local" },
            auth: {},
        });

        expect(result._unsafeUnwrap()).toEqual(startedApproval);
        expect(calls).toHaveLength(1);
    });
});

describe("POST {A}/run/:runId/retry", () => {
    const attemptId = "0192f0c1-2222-7000-8000-00000000000a";
    const retried: RunRetry = { runId: attemptId, retriedFromRunId: "r1", planId: "pln-0000000a" };

    beforeEach(() => {
        __resetTurnsForTest();
    });
    afterEach(() => {
        __resetTurnsForTest();
    });

    /** The route over a fake retry that records its inputs and gives `outcome`. `attempt` is the run that an earlier request with the same attempt id started. */
    function retryApp(
        outcome: () => ResultAsync<RunRetry, RetryRunRefusal>,
        attempt: CortexRunRow | null = null,
    ): { app: Hono<ServerEnv<Runtime>>; inputs: RetryRunInput[] } {
        const inputs: RetryRunInput[] = [];
        const app = appWith({
            getRun: (_pool, runId) => okAsync(runId === attemptId ? attempt : null),
            retryRun: (_runtime, input) => {
                inputs.push(input);
                return outcome();
            },
        });
        return { app, inputs };
    }

    function retry(app: Hono<ServerEnv<Runtime>>, analysisId: string, body: unknown = { attemptId }): Response | Promise<Response> {
        return app.request(`/api/v1/analyses/${analysisId}/run/r1/retry`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
    }

    function activityOf(analysisId: string): number | undefined {
        const page = listAnalysisPage({ projectId: null, sort: "created", limit: 100, offset: 0 })._unsafeUnwrap();
        return page.items.find((item) => item.analysis.id === analysisId)?.lastActivityAt;
    }

    test("a failed run starts again: 201 with the new run, under the local identity and the project of the analysis", async () => {
        const analysisId = seedAnalysis();
        const before = present(activityOf(analysisId));
        await Bun.sleep(5);
        const { app, inputs } = retryApp(() => okAsync(retried));

        const response = await retry(app, analysisId);

        expect(response.status).toBe(201);
        expect(await jsonBody(response)).toEqual(retried);
        expect(inputs).toMatchObject([{ attemptId, analysisId, projectId: "p1", runId: "r1", identity: { user: "local", org: "local" } }]);
        expect(inputs[0]?.threadId).toBe("current");
        expect(present(activityOf(analysisId))).toBeGreaterThan(before);
    });

    test("the client of the terminal UI starts the retry through this route, and reads the message of a refusal", async () => {
        const analysisId = seedAnalysis();
        const optsOf = (app: Hono<ServerEnv<Runtime>>): ClientOpts => ({
            discover: () => okAsync({ baseUrl: "http://127.0.0.1", token: "t" }),
            fetch: (url, init) => Promise.resolve(app.request(url, init)),
        });
        const { app, inputs } = retryApp(() => okAsync(retried));

        expect((await retryRun(analysisId, "r1", { attemptId }, optsOf(app)))._unsafeUnwrap()).toEqual(retried);
        expect(inputs).toMatchObject([{ attemptId, analysisId, runId: "r1" }]);
        expect(inputs[0]?.threadId).toBe("current");

        const busy = retryApp(() => errAsync({ type: "plan_already_running", planId: "pln-1", activeRunId: "r2" }));
        const refused = (await retryRun(analysisId, "r1", { attemptId }, optsOf(busy.app)))._unsafeUnwrapErr();
        expect(describeClientError(refused)).toBe("A run of plan pln-1 is active. (HTTP 409 conflict)");
    });

    test("the thread of the body gets to the retry, also while a turn runs on it", async () => {
        const analysisId = seedAnalysis();
        startTurn({ turnId: "turn-1", threadId: "t1", analysisId }, new Date(), new AbortController());
        const { app, inputs } = retryApp(() => okAsync(retried));

        expect((await retry(app, analysisId, { attemptId, threadId: "t1" })).status).toBe(201);
        expect(inputs[0]?.threadId).toBe("t1");
    });

    test("the same request again gets to the retry with its own thread, also after a different chat became the current one", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => okAsync(retried), runRow({ runId: attemptId, analysisId, threadId: "older" }));

        expect((await retry(app, analysisId)).status).toBe(201);
        expect((await retry(app, analysisId, { attemptId, threadId: "older" })).status).toBe(201);
        expect(inputs.map((input) => input.threadId)).toEqual([undefined, "older"]);
    });

    test("a run of a different analysis with the attempt id is no earlier request, thus an older chat still gives 404", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => okAsync(retried), runRow({ runId: attemptId, analysisId: "another", threadId: "older" }));

        expect((await retry(app, analysisId, { attemptId, threadId: "older" })).status).toBe(404);
        expect(inputs).toEqual([]);
    });

    test("an attempt id in upper case finds its earlier request", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => okAsync(retried), runRow({ runId: attemptId, analysisId, threadId: "older" }));

        expect((await retry(app, analysisId, { attemptId: attemptId.toUpperCase(), threadId: "older" })).status).toBe(201);
        expect(inputs).toMatchObject([{ attemptId, threadId: "older" }]);
    });

    test("a retry for an older chat of the analysis gives 404, and starts no run", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => okAsync(retried));

        const response = await retry(app, analysisId, { attemptId, threadId: "older" });

        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toMatchObject({ error: "not_found", message: "Thread not found." });
        expect(inputs).toEqual([]);
    });

    test("the retry starts the run under the lock of the project, and releases it after a refusal", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => errAsync({ type: "run_not_found", runId: "r1" }));
        const release = await lockProjects(["p1"]);
        const response = Promise.resolve(retry(app, analysisId));
        for (let turn = 0; turn < 20; turn += 1) await Bun.sleep(1);
        expect(inputs).toEqual([]);
        release();
        expect((await response).status).toBe(404);
        (await lockProjects(["p1"]))();
    });

    test("a retry that throws gives 500 and releases the lock of the project", async () => {
        const analysisId = seedAnalysis();
        const { app } = retryApp(() => {
            throw new Error("the engine is gone");
        });
        const response = await retry(app, analysisId);
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain("the engine is gone");
        (await lockProjects(["p1"]))();
    });

    test("the same request again gives the same 201 body, and it notes the activity again", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => okAsync(retried));
        const first = await retry(app, analysisId);
        const noted = present(activityOf(analysisId));
        await Bun.sleep(5);
        const answers = [first, await retry(app, analysisId)];
        expect(present(activityOf(analysisId))).toBeGreaterThan(noted);
        expect(answers.map(({ status }) => status)).toEqual([201, 201]);
        expect(await Promise.all(answers.map(jsonBody))).toEqual([retried, retried]);
        expect(inputs.map((input) => input.attemptId)).toEqual([attemptId, attemptId]);
    });

    test("an analysis with no row gives 404, and no retry", async () => {
        const { app, inputs } = retryApp(() => okAsync(retried));
        const response = await retry(app, "a-gone");
        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toEqual({ error: "not_found", message: "Analysis not found." });
        expect(inputs).toEqual([]);
    });

    test("each refusal gives its status, code, and details", async () => {
        const analysisId = seedAnalysis();
        const planId = "pln-0000000a";
        const cases: Array<[RetryRunRefusal, number, object]> = [
            [{ type: "run_not_found", runId: "r1" }, 404, { error: "not_found", message: "This analysis has no run r1." }],
            [{ type: "thread_not_found" }, 404, { error: "not_found", message: "Thread not found." }],
            [{ type: "plan_not_found", planId }, 404, { error: "not_found", message: `This analysis has no plan ${planId}.` }],
            [{ type: "not_thread_owner" }, 403, { error: "forbidden" }],
            [{ type: "scope_refused", reason: "projectId is not a safe id" }, 500, { error: "internal_error" }],
            [
                { type: "run_not_failed", runId: "r1", status: "completed" },
                409,
                { error: "conflict", details: { reason: "run_not_failed", status: "completed" } },
            ],
            [{ type: "run_has_no_plan", runId: "r1" }, 409, { error: "conflict", details: { reason: "run_has_no_plan" } }],
            [
                { type: "plan_already_running", planId, activeRunId: "r2" },
                409,
                { error: "conflict", details: { reason: "plan_already_running", activeRunId: "r2" } },
            ],
            [{ type: "retry_attempt_conflict" }, 409, { error: "conflict", details: { reason: "retry_attempt_conflict" } }],
            [
                { type: "packages_missing", missing: ["scanpy"], collisions: [] },
                409,
                { error: "conflict", details: { reason: "packages_missing", missing: ["scanpy"], collisions: [] } },
            ],
            [{ type: "store_failed", cause: new Error("secret") }, 500, { error: "internal_error" }],
        ];
        for (const [refusal, status, body] of cases) {
            const response = await retry(retryApp(() => errAsync(refusal)).app, analysisId);
            expect(response.status).toBe(status);
            expect(await jsonBody(response)).toMatchObject(body);
        }
    });

    test("400 for a body with no attempt id, an attempt id that is not a UUID, or a thread id that is empty or not safe, and no retry", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => okAsync(retried));
        for (const body of [{}, { attemptId: "r2" }, { attemptId, threadId: "" }, { attemptId, threadId: "../t1" }, { attemptId, threadId: "t 1" }]) {
            const response = await retry(app, analysisId, body);
            expect(response.status).toBe(400);
            expect(await jsonBody(response)).toMatchObject({ error: "validation_error" });
        }
        expect(inputs).toEqual([]);
    });

    test("a stop refuses a retry with 503 `draining`, and no run starts", async () => {
        const analysisId = seedAnalysis();
        const { app, inputs } = retryApp(() => okAsync(retried));
        refuseNewTurns();
        const response = await retry(app, analysisId);
        expect(response.status).toBe(503);
        expect(await jsonBody(response)).toMatchObject({ error: "draining" });
        expect(inputs).toEqual([]);
    });
});

describe("planTitleOf and planStepNames", () => {
    test.each([
        ["a plan that is null", null],
        ["a plan that is an array", [{ title: "Liver DE" }]],
        ["a plan that is a string", "Liver DE"],
        ["a plan with no title", { steps: [] }],
        ["a plan with a title that is a number", { title: 7 }],
        ["a plan with a title of spaces", { title: "   " }],
    ])("%s gives no title", (_name, plan) => {
        expect(planTitleOf(plan)).toBeNull();
    });

    test("a title is trimmed", () => {
        expect(planTitleOf({ title: "  Liver DE " })).toBe("Liver DE");
    });

    test.each([
        ["a plan that is null", null],
        ["a plan that is an array", [{ id: "s1", name: "Load" }]],
        ["a plan with steps that are not a list", { steps: { id: "s1", name: "Load" } }],
        ["a plan with no steps", {}],
    ])("%s gives no step names", (_name, plan) => {
        expect(planStepNames(plan).size).toBe(0);
    });

    test("a step that is not an object, or has no usable id or name, is skipped", () => {
        const names = planStepNames({
            steps: [null, "s0", ["s1"], { id: "s2" }, { id: 3, name: "Numbered" }, { id: "s4", name: "   " }, { id: "s5", name: " Load " }],
        });
        expect([...names]).toEqual([["s5", "Load"]]);
    });
});
