/** The launch of a run in one transaction (run-launch spec), over the real engine and a real Postgres. */

import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { context, propagation, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { Pool } from "pg";

import { setupDbosForTests, waitForTerminal, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import type { DbError } from "../../lib/db-result.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { upsertPlan } from "../../state/plans.js";
import { insertRun } from "../../state/runs.js";
import { ATTR_INFLEXA_RUN_ID, createDbosRunLauncher, RUN_QUEUE } from "../dbos-run-launcher.js";
import { RUN_END_WORKFLOW, runEndIdOf, type RunLauncher } from "../run-launcher.js";

// An engine that an earlier test file launched refuses a registration. A plain shutdown keeps the workflows that are
// registered, and `beforeAll` launches the engine again.
if (DBOS.isInitialized()) await DBOS.shutdown();

type Input = { readonly runId: string };

let rig: DbosTestRig;
let launcher: RunLauncher;
/** What the body of each run found at its start. */
const started = new Map<string, { rowExists: boolean; parent: string | undefined; atMs: number }>();

const run = DBOS.registerWorkflow(
    async ({ runId }: Input): Promise<void> => {
        await DBOS.runStep(
            async () => {
                const { rowCount } = await rig.pool.query("SELECT 1 FROM cortex_runs WHERE run_id = $1", [runId]);
                const status = await DBOS.getWorkflowStatus(runId);
                started.set(runId, { rowExists: rowCount === 1, parent: status?.parentWorkflowID ?? undefined, atMs: Date.now() });
            },
            { name: "look" },
        );
    },
    { name: "launch-with-rows-run" },
);

const launchFrom = DBOS.registerWorkflow(
    (input: Input & { readonly planId: string }) => DBOS.runStep(async () => (await launch(input.planId, input.runId))._unsafeUnwrap(), { name: "tool-call" }),
    { name: "launch-with-rows-caller" },
);

/** A workflow that says that it runs, and then waits for a release. */
const hold = DBOS.registerWorkflow(
    async (_id: string): Promise<void> => {
        await DBOS.setEvent("held", true);
        await DBOS.recv("release", 60);
    },
    { name: "launch-with-rows-hold" },
);

let plans = 0;
async function newPlan(): Promise<string> {
    const planId = `pln-${(plans++).toString(16).padStart(8, "0")}`;
    const plan = { analytical_narrative: "n", created_at: "2026-01-01T00:00:00Z", steps: [] };
    (await upsertPlan(rig.pool, { planId, analysisId: "a1", plan }))._unsafeUnwrap();
    return planId;
}

function launch(planId: string, runId: string): ResultAsync<boolean, DbError> {
    return launcher.launchWith(run, { workflowId: runId }, (client) =>
        insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => ({ runId })),
    );
}

async function stored(runIds: readonly string[]): Promise<{ runs: number; workflows: number }> {
    const runs = await rig.pool.query("SELECT 1 FROM cortex_runs WHERE run_id = ANY($1)", [runIds]);
    const workflows = await rig.pool.query("SELECT 1 FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)", [runIds]);
    return { runs: runs.rows.length, workflows: workflows.rows.length };
}

beforeAll(async () => {
    rig = await setupDbosForTests("launch-with-rows");
    if (!DBOS.isInitialized()) await DBOS.launch();
    launcher = createDbosRunLauncher({ pool: rig.pool });
    (await upsertAnalysis(rig.pool, "a1"))._unsafeUnwrap();
});

describe("RunLauncher.launchWith", () => {
    it("commits the row and the workflow together, and the body finds its row", async () => {
        const runId = randomUUID();
        (await launch(await newPlan(), runId))._unsafeUnwrap();

        expect(await stored([runId])).toEqual({ runs: 1, workflows: 1 });
        expect((await waitForTerminal(runId))?.status).toBe("SUCCESS");
        expect(started.get(runId)?.rowExists).toBe(true);
    });

    it("starts the end of the run that the rows ended in the same transaction, outside the queue of the runs", async () => {
        const planId = await newPlan();
        const [runId, endedId] = [randomUUID(), randomUUID()];
        const opts = { workflowId: runId, endsRunId: endedId };

        const refused = await launcher.launchWith(run, opts, () => errAsync("refused" as const));
        expect(refused._unsafeUnwrapErr()).toBe("refused");
        expect(await DBOS.getWorkflowStatus(runEndIdOf(endedId))).toBeNull();

        const launched = await launcher.launchWith(run, opts, (client) =>
            insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => ({ runId })),
        );
        expect(launched._unsafeUnwrap()).toBe(true);

        // The workflow has one registration in the process of the tests, and `run-pause.test.ts` owns it. Thus this test reads only its row.
        // A paused run holds its place in the queue of the runs until its end, thus its end has its own queue.
        const end = await DBOS.getWorkflowStatus(runEndIdOf(endedId));
        expect(end).toMatchObject({ workflowName: RUN_END_WORKFLOW, input: [endedId, runId], queueName: "analysis-run-ends" });
        await DBOS.cancelWorkflow(runEndIdOf(endedId));
        expect((await waitForTerminal(runId))?.status).toBe("SUCCESS");
    });

    it("leaves no row and no workflow when the rows are refused", async () => {
        const planId = await newPlan();
        const runId = randomUUID();
        const refused = await launcher.launchWith(run, { workflowId: runId }, (client) =>
            insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).andThen(() => errAsync("refused" as const)),
        );

        expect(refused._unsafeUnwrapErr()).toBe("refused");
        expect(await stored([runId])).toEqual({ runs: 0, workflows: 0 });
    });

    it("leaves no row when the enqueue is refused", async () => {
        const runId = randomUUID();
        // DBOS refuses an id that a workflow of a different name holds.
        await (await DBOS.startWorkflow(launchFrom, { workflowID: runId })({ planId: await newPlan(), runId: randomUUID() })).getResult();

        const refused = await launch(await newPlan(), runId);

        expect(refused._unsafeUnwrapErr()).toMatchObject({ op: "runLauncher.enqueue" });
        expect(await stored([runId])).toEqual({ runs: 0, workflows: 1 });
    });

    it("leaves no row when a workflow of the same run id exists, because it has the input of a different launch", async () => {
        const runId = randomUUID();
        (await launch(await newPlan(), runId))._unsafeUnwrap();
        await waitForTerminal(runId);
        await rig.pool.query("DELETE FROM cortex_runs WHERE run_id = $1", [runId]);

        expect((await launch(await newPlan(), runId))._unsafeUnwrapErr()).toMatchObject({ op: "runLauncher.enqueue" });
        expect(await stored([runId])).toEqual({ runs: 0, workflows: 1 });
    });

    it("keeps the limits that an operator gave the queue", async () => {
        const queue = await DBOS.registerQueue(RUN_QUEUE, { globalConcurrency: 50 });
        try {
            const other = createDbosRunLauncher({ pool: rig.pool });
            const [planId, runId] = [await newPlan(), randomUUID()];
            const launched = await other.launchWith(run, { workflowId: runId }, (client) =>
                insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => ({ runId })),
            );
            launched._unsafeUnwrap();
            expect(await queue.getGlobalConcurrency()).toBe(50);
        } finally {
            await queue.setGlobalConcurrency(undefined);
        }
    });

    it("starts one run when 8 callers launch one plan at the same time", async () => {
        const planId = await newPlan();
        const runIds = Array.from({ length: 8 }, () => randomUUID());

        const outcomes = await Promise.all(runIds.map((runId) => launch(planId, runId)));

        expect(outcomes.filter((outcome) => outcome.isOk())).toHaveLength(1);
        for (const outcome of outcomes) {
            if (outcome.isErr()) expect(outcome.error).toMatchObject({ type: "constraint_violation", constraint: "idx_cortex_runs_active_plan" });
        }
        expect(await stored(runIds)).toEqual({ runs: 1, workflows: 1 });
    });

    it("starts one run when two callers launch one run id at the same time", async () => {
        const runId = randomUUID();
        const planIds = [await newPlan(), await newPlan()];
        const outcomes = await Promise.all(planIds.map((planId) => launch(planId, runId)));

        expect(outcomes.filter((outcome) => outcome.isOk())).toHaveLength(1);
        expect(await stored([runId])).toEqual({ runs: 1, workflows: 1 });
    });

    it("commits through a pool with one connection", async () => {
        const single = new Pool({ ...rig.pool.options, password: rig.pool.options.password, max: 1, connectionTimeoutMillis: 2_000 });
        try {
            const planId = await newPlan();
            const runId = randomUUID();
            const launched = await createDbosRunLauncher({ pool: single }).launchWith(run, { workflowId: runId }, (client) =>
                insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => ({ runId })),
            );
            launched._unsafeUnwrap();
            expect(await stored([runId])).toEqual({ runs: 1, workflows: 1 });
        } finally {
            await single.end();
        }
    });

    it("commits the rows and starts no workflow when the caller gives no input", async () => {
        const runId = randomUUID();
        const planId = await newPlan();
        const launched = await launcher.launchWith(run, { workflowId: runId }, (client) =>
            insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => null),
        );

        expect(launched._unsafeUnwrap()).toBe(false);
        expect(await stored([runId])).toEqual({ runs: 1, workflows: 0 });
    });

    it("runs at most the limit of a queue at one time, one for each partition, and the lowest priority number first", async () => {
        const queue = { name: `limited-${randomUUID()}`, workerConcurrency: 2 };
        const enter = async (id: string, partitionKey: string, priority: number): Promise<void> => {
            const launched = await launcher.launchWith(hold, { workflowId: id, place: { queue, partitionKey }, priority }, () => okAsync(id));
            expect(launched._unsafeUnwrap()).toBe(true);
        };
        const ids = { first: randomUUID(), second: randomUUID(), late: randomUUID(), soon: randomUUID() };
        await enter(ids.first, "a", 0);
        await enter(ids.second, "b", 0);
        await DBOS.getEvent(ids.first, "held", 30);
        await DBOS.getEvent(ids.second, "held", 30);
        await enter(ids.late, "a", 5);
        await enter(ids.soon, "a", 1);

        await DBOS.send(ids.first, "go", "release");
        await DBOS.getEvent(ids.soon, "held", 30);
        expect((await DBOS.getWorkflowStatus(ids.second))?.status).toBe("PENDING");
        expect((await DBOS.getWorkflowStatus(ids.late))?.status).toBe("ENQUEUED");

        for (const id of [ids.second, ids.soon, ids.late]) await DBOS.send(id, "go", "release");
        expect((await waitForTerminal(ids.late))?.status).toBe("SUCCESS");
    });

    it("writes the limit that the caller gives over the limit of an earlier host", async () => {
        const name = `limited-${randomUUID()}`;
        const earlier = await DBOS.registerQueue(name, { workerConcurrency: 1, partitionWorkerConcurrency: 1 });
        const id = randomUUID();
        (
            await createDbosRunLauncher({ pool: rig.pool }).launchWith(
                hold,
                { workflowId: id, place: { queue: { name, workerConcurrency: 3 }, partitionKey: "a" } },
                () => okAsync(id),
            )
        )._unsafeUnwrap();

        expect(await earlier.getWorkerConcurrency()).toBe(3);
        await DBOS.send(id, "go", "release");
        await waitForTerminal(id);
    });

    it("makes no child of the workflow whose step launches the run", async () => {
        const runId = randomUUID();
        await (await DBOS.startWorkflow(launchFrom)({ planId: await newPlan(), runId })).getResult();
        await waitForTerminal(runId);

        expect(started.get(runId)).toMatchObject({ rowExists: true, parent: undefined });
    });
});

describe("the trace of a launch", () => {
    let exporter: InMemorySpanExporter;
    let provider: NodeTracerProvider;

    beforeEach(() => {
        exporter = new InMemorySpanExporter();
        provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
        provider.register();
    });

    afterEach(async () => {
        await provider.shutdown();
        trace.disable();
        context.disable();
        propagation.disable();
    });

    it("is a root span of its own with a link to the span of the caller, and each of the two names the run", async () => {
        const chat = trace.getTracer("test").startSpan("POST /chat");
        const [planId, runId] = [await newPlan(), randomUUID()];
        (await context.with(trace.setSpan(context.active(), chat), () => launch(planId, runId)))._unsafeUnwrap();
        chat.end();

        const spans = exporter.getFinishedSpans();
        const root = spans.find((span) => span.name === "launch run");
        expect(root?.parentSpanContext).toBeUndefined();
        expect(root?.spanContext().traceId).not.toBe(chat.spanContext().traceId);
        expect(root?.links.map((link) => link.context)).toEqual([chat.spanContext()]);
        expect(root?.attributes[ATTR_INFLEXA_RUN_ID]).toBe(runId);
        expect(spans.find((span) => span.name === "POST /chat")?.attributes[ATTR_INFLEXA_RUN_ID]).toBe(runId);
    });

    it("has a span for a launch that fails, and none for rows with no start", async () => {
        const refuse = (): ResultAsync<never, "refused"> => errAsync("refused" as const);
        (await launcher.launchWith(run, { workflowId: randomUUID() }, refuse))._unsafeUnwrapErr();
        expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(["launch run"]);

        (await launcher.launchWith(run, { workflowId: randomUUID() }, () => okAsync(null)))._unsafeUnwrap();
        expect(exporter.getFinishedSpans()).toHaveLength(1);
    });
});
