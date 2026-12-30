/**
 * The facts that a run keeps for the provenance log (provenance-recorder spec), with the real launch, the real engine, the real
 * body, and the real canceler. The recorder keeps the rows and sends nothing.
 */

import { afterAll, beforeAll, describe, expect, it, mock, setDefaultTimeout, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";

import { createWork } from "../../../../app/work.js";
import { executionLeft } from "../../../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, waitForTerminal, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { createCapturingLogger, type CapturingLogger } from "../../../../__tests__/setup/logger.js";
import { captureMetrics } from "../../../../__tests__/setup/metrics.js";
import { asKept, keepingRecorder, keptFacts } from "../../../../__tests__/setup/prov-facts.js";
import { reportAtStepsEnd } from "../../../../__tests__/setup/run-agent.js";
import { noDeadRun } from "../../../../__tests__/setup/run-launcher.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../../../auth/local-run-authorizer.js";
import type { AgentSession } from "../../../../auth/types.js";
import { createNoopRunCharge } from "../../../../billing/noop-run-charge.js";
import { createInMemoryCatalog, TEST_RUN_MODELS, testCatalogServices } from "../../../../catalog/memory.js";
import { singleCatalog } from "../../../../catalog/owner.js";
import { createDbosRunLauncher } from "../../../../execution/dbos-run-launcher.js";
import { createRunCanceler } from "../../../../execution/run-canceler.js";
import { defaultKindRegistry } from "../../../../inbox/kinds.js";
import type { Connectable } from "../../../../lib/db-result.js";
import { createPostgresMemory } from "../../../../memory/postgres-memory.js";
import { createThreadStore } from "../../../../memory/thread-store.js";
import type { ProvFact } from "../../../../provenance/event-map.js";
import type { ProvFactKeeper } from "../../../../provenance/recorder.js";
import type { RunProvenanceEvent } from "../../../../provenance/seam.js";
import { unusedChatProvider } from "../../../../providers/__fixtures__/chat-provider.js";
import type { Querier } from "../../../../state/db.js";
import { insertStepExecution, queryRun, queryStepsByRun, updateStepExecution, upsertAnalysis, upsertPlan } from "../../../../state/index.js";
import type { CortexRunRow, StepExecutionRow } from "../../../../state/schema.js";
import { begin, blockedBehind } from "../../../../state/test/__fixtures__/locks.js";
import { launchPlanRun } from "../../../../tools/execute-analysis.js";
import { readAccessOver } from "../../../../workspace/__fixtures__/read-access.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../../workspace/project-view.js";
import { runExecuteAnalysisBody, type ExecuteAnalysisInput, type ExecuteAnalysisResult } from "../../../execute-analysis.js";
import type { SandboxStepInput, SandboxStepResult } from "../../../sandbox-step.js";

setDefaultTimeout(60_000);

// An engine that an earlier test file launched refuses a registration. A plain shutdown keeps the workflows that are
// registered, and `beforeAll` launches the engine again.
if (DBOS.isInitialized()) await DBOS.shutdown();

const USER = "u-42";

/** What a step does after it wrote its start. `dies` ends with no last write, and `waits` runs until `released` or a cancel. */
type StepAct = "completes" | "blocks" | "dies" | "waits" | "waitsForCancel";

type RunCase = {
    readonly analysisId: string;
    readonly runId: string;
    readonly steps: Readonly<Record<string, StepAct>>;
    readonly dependsOn: Readonly<Record<string, readonly string[]>>;
    readonly provRecorder?: ProvFactKeeper;
    readonly pool: Querier & Connectable;
    readonly logger: CapturingLogger;
    readonly view: () => Promise<ProjectView>;
    readonly planSummary?: string;
    /** The dispatch of this step throws, thus the body fails there. */
    readonly brokenStep?: string;
    /** The body of the run waits for it before its first operation. */
    readonly hold?: Promise<unknown>;
    readonly released: ReturnType<typeof Promise.withResolvers<undefined>>;
    /** The steps that started. */
    readonly started: string[];
    /** The events of today, which carry the times of the body. */
    readonly events: RunProvenanceEvent[];
};

const cases = new Map<string, RunCase>();
let rig: DbosTestRig;
let workspaceRoot: string;
/** Runs one time, before the first try of the next status write. */
let beforeStatusWrite: (() => void) | undefined;

function caseOf(runId: string): RunCase {
    const found = cases.get(runId);
    if (found === undefined) throw new Error(`no case for the run ${runId}`);
    return found;
}

const step = DBOS.registerWorkflow(
    async ({ runId, stepId, analysisId, agentId, level }: SandboxStepInput): Promise<SandboxStepResult> => {
        const current = caseOf(runId);
        current.started.push(stepId);
        const childWorkflowId = DBOS.workflowID ?? null;
        await DBOS.runStep(async () => {
            (await insertStepExecution(rig.pool, { runId, stepId, analysisId, wave: level, agentId, childWorkflowId }))._unsafeUnwrap();
        });
        const act = current.steps[stepId];
        if (act === "dies") throw new Error("the process of the step died");
        if (act === "waits") await Promise.race([current.released.promise, DBOS.recv("never", 600)]);
        if (act === "waitsForCancel") await DBOS.recv("never", 600);
        const blocks = act === "blocks";
        await DBOS.runStep(async () => {
            (await updateStepExecution(rig.pool, runId, stepId, { status: blocks ? "blocked" : "completed", durationMs: 7 }))._unsafeUnwrap();
        });
        return { status: blocks ? "blocked" : "complete", durationMs: 7, finishReason: "stop", error: null, summarized: false };
    },
    { name: "run-facts-step" },
);

const body = DBOS.registerWorkflow(
    async (input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> => {
        const current = caseOf(input.runSession.runFrame.runId);
        await current.hold;
        return await runExecuteAnalysisBody(
            {
                ...input,
                planSummary: current.planSummary ?? input.planSummary,
                planStepById: Object.fromEntries(Object.entries(input.planStepById).filter(([stepId]) => stepId !== current.brokenStep)),
            },
            {
                catalogs: singleCatalog(createInMemoryCatalog()),
                runItems: { kinds: defaultKindRegistry(), wake: (threadId) => reportAtStepsEnd(rig.pool, threadId) },
                pool: current.pool,
                provider: unusedChatProvider(),
                embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
                sandboxStepCallable: step,
                resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
                resolveProjectView: current.view,
                readAccess: readAccessOver(workspaceRoot),
                memory: createPostgresMemory({ pool: rig.pool }),
                synthesisModel: "test-model",
                runCharge: createNoopRunCharge(),
                runAuthorizer: createLocalRunAuthorizer(),
                logger: current.logger,
                provenance: { emitRunEvent: (event) => current.events.push(event) },
                provRecorder: current.provRecorder,
            },
        );
    },
    { name: "run-facts-execute-analysis" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("run_facts_body");
    workspaceRoot = await mkdtemp(join(tmpdir(), "run-facts-"));
    // The waits between the tries of a status write are not under test.
    const runStep = DBOS.runStep.bind(DBOS);
    spyOn(DBOS, "runStep").mockImplementation((act, config) => {
        if (config?.name === "persist-final-status") {
            beforeStatusWrite?.();
            beforeStatusWrite = undefined;
        }
        return runStep(act, { ...config, intervalSeconds: 0.01, backoffRate: 1 });
    });
});

afterAll(async () => {
    mock.restore();
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

/** Launch a plan whose steps do these acts. The host has a log unless `provRecorder` is `undefined`. */
async function launch(
    steps: RunCase["steps"],
    over: Partial<Omit<RunCase, "steps">> & { readonly approvedAtMs?: number } = {},
): Promise<RunCase & { readonly planId: string; readonly threadId: string }> {
    const runId = randomUUID();
    const analysisId = randomUUID();
    const [planId, threadId] = [`pln-${runId.slice(0, 8)}`, `t-${runId}`];
    const current: RunCase = {
        analysisId,
        runId,
        steps,
        dependsOn: {},
        provRecorder: keepingRecorder(rig.pool),
        pool: rig.pool,
        logger: createCapturingLogger(),
        view: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        released: Promise.withResolvers(),
        started: [],
        events: [],
        ...over,
    };
    cases.set(runId, current);
    (await upsertAnalysis(rig.pool, analysisId))._unsafeUnwrap();
    (await createThreadStore(rig.pool).createThread({ threadId, analysisId, userId: USER }))._unsafeUnwrap();
    const planStep = (id: string) => ({
        id,
        name: id,
        track: "T1",
        step_type: "analysis",
        question: "do it",
        acceptance_criteria: ["completes"],
        depends_on: [...(current.dependsOn[id] ?? [])],
        agent: "analyst",
        maxSteps: 10,
    });
    const plan = { title: "Plan", analytical_narrative: "n", created_at: "2026-01-01T00:00:00Z", steps: Object.keys(steps).map(planStep) };
    (await upsertPlan(rig.pool, { planId, analysisId, plan }))._unsafeUnwrap();
    const session: AgentSession = {
        identity: { user: USER, org: "org-1" },
        scope: { kind: "analysis", analysisId, projectId: "p1", threadId },
        provenance: { agentId: "conversation-agent", callPath: [] },
        auth: makeLocalAuth(),
    };
    const launched = await launchPlanRun(
        {
            pool: rig.pool,
            services: testCatalogServices(createInMemoryCatalog()),
            runModels: TEST_RUN_MODELS,
            executeAnalysisWorkflow: body,
            runAuthorizer: createLocalRunAuthorizer(),
            runLauncher: createDbosRunLauncher({ pool: rig.pool }),
            endDeadRun: noDeadRun,
            provRecorder: current.provRecorder,
        },
        { session, planId, runId, approvedAtMs: over.approvedAtMs },
    );
    expect(launched._unsafeUnwrap()).toEqual({ runId, started: true });
    return { ...current, planId, threadId };
}

const cancelerOf = ({ provRecorder, logger }: RunCase) =>
    createRunCanceler({ pool: rig.pool, runCharge: createNoopRunCharge(), runAuthorizer: createLocalRunAuthorizer(), provRecorder, logger });

const sessionOf = ({ analysisId }: RunCase) =>
    ({ identity: { user: USER, org: "org-1" }, scope: { kind: "analysis", analysisId, projectId: "p1" }, auth: makeLocalAuth() }) as const;

const cancel = (run: RunCase) => cancelerOf(run).cancel(run.runId, { ...sessionOf(run), provenance: { agentId: "cancel-route", callPath: [] } });

/** The end of the run in the engine, after its body left. The engine shows a cancel before the body leaves, and that body could still write. */
async function endOf({ runId }: RunCase): Promise<string | undefined> {
    const end = await waitForTerminal(runId, 30_000);
    await executionLeft(runId);
    return end?.status;
}

async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await sleep(20);
    }
}

async function rowOf({ runId }: RunCase): Promise<CortexRunRow> {
    const row = (await queryRun(rig.pool, runId))._unsafeUnwrap();
    if (row === null) throw new Error(`no row for the run ${runId}`);
    return row;
}

const stepRowsOf = async ({ runId }: RunCase): Promise<StepExecutionRow[]> => (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap();

const statusesOf = async (current: RunCase): Promise<Record<string, string>> =>
    Object.fromEntries((await stepRowsOf(current)).map(({ stepId, status }) => [stepId, status]));

/** The start as the body keeps it. */
function startOf(current: RunCase, indexRootIds: readonly string[] | "unknown" = []): ProvFact {
    const event = current.events.find((candidate) => candidate.type === "run_started");
    if (event?.type !== "run_started") throw new Error("the body emitted no start");
    const { analysisId, runId } = current;
    return { type: "run_started", analysisId, runId, userId: USER, planSummary: event.planSummary, indexRootIds, atMs: event.atMs };
}

/** The start as the canceler keeps it for a body that kept none. */
async function startOfRow(current: RunCase): Promise<ProvFact> {
    const { analysisId, runId } = current;
    return { type: "run_started", analysisId, runId, userId: USER, indexRootIds: "unknown", atMs: Date.parse((await rowOf(current)).startedAt) };
}

async function stepEndOf(current: RunCase, stepId: string, status: "completed" | "failed" | "canceled"): Promise<ProvFact[]> {
    const row = (await stepRowsOf(current)).find((candidate) => candidate.stepId === stepId);
    if (row?.completedAt == null) throw new Error(`the step ${stepId} has no end`);
    const { analysisId, runId } = current;
    const { models, durationMs } = row;
    return [
        { type: "step_completed", analysisId, runId, stepId, status, models, durationMs: durationMs ?? undefined, atMs: Date.parse(row.completedAt) },
        { type: "step_reads", analysisId, runId, stepId, reads: "cut" },
    ];
}

/** The end as the body keeps it. */
function bodyEndOf(current: RunCase): ProvFact {
    const event = current.events.find((candidate) => candidate.type === "run_completed");
    if (event?.type !== "run_completed") throw new Error("the body emitted no end");
    const { analysisId, runId } = current;
    return { type: "run_completed", analysisId, runId, endedBy: "body", status: event.status, atMs: event.atMs };
}

async function externalEndOf(current: RunCase, status: "canceled" | "completed" | "partial"): Promise<ProvFact> {
    const { analysisId, runId } = current;
    return { type: "run_completed", analysisId, runId, endedBy: "external", status, atMs: Date.parse((await rowOf(current)).completedAt ?? "") };
}

/** Two steps of one level start at the same time, thus the order of their ends is the one of their starts. */
const byName = <T extends { readonly eventId: string }>(facts: readonly T[]): T[] => [...facts].sort((a, b) => a.eventId.localeCompare(b.eventId));

const viewOf = (...ids: string[]): ProjectView => ({
    ...EMPTY_PROJECT_VIEW,
    project: {
        indexRoots: ids.map((indexRootId) => ({ indexRootId, name: indexRootId, root: { hostPath: join(workspaceRoot, indexRootId) }, protected: false })),
    },
});

/** The database of the body. `before` gets each statement first, and it can hold the statement or refuse it. */
function databaseWith(before: (statement: string) => void | Promise<void>): Querier & Connectable {
    const over = (q: Querier): Querier => ({
        query: async (statement, values) => {
            await before(typeof statement === "string" ? statement : statement.text);
            return await q.query(statement, values);
        },
    });
    return {
        ...over(rig.pool),
        connect: async () => {
            const client = await rig.pool.connect();
            return { ...over(client), release: (destroy) => client.release(destroy) };
        },
    };
}

/** The database of the body, which refuses each statement that `refuses` selects. A later try can pass, unless the server gives the reason. */
const databaseWithout = (refuses: (statement: string) => boolean, error = new Error("the database is away")): Querier & Connectable =>
    databaseWith((statement) => {
        if (refuses(statement)) throw error;
    });

/** An answer of the server that no later try of the same statement changes. */
const REFUSED = Object.assign(new Error("permission denied"), { code: "42501", severity: "ERROR" });

const isStatusWrite = (statement: string): boolean => statement.includes("UPDATE cortex_runs") && statement.includes("SET status = $1");
const isStepEnd = (statement: string): boolean => statement.includes("UPDATE cortex_step_executions");

describe("a run that ends by itself", () => {
    it("has its approval, its start with the source folders, the end of each started step, and one end", async () => {
        const approvedAtMs = Date.now();
        const steps = { done: "completes", stuck: "blocks", dead: "dies", never: "completes" } as const;
        const run = await launch(steps, { approvedAtMs, dependsOn: { never: ["stuck"] }, view: () => Promise.resolve(viewOf("root-1", "root-2")) });
        const { analysisId, runId, threadId, planId } = run;
        expect(await endOf(run)).toBe("SUCCESS");

        expect((await rowOf(run)).status).toBe("partial");
        expect(await statusesOf(run)).toEqual({ done: "completed", stuck: "blocked", dead: "failed", never: "skipped", synthesis: "skipped" });
        const kept = await keptFacts(rig.pool, analysisId);
        const ends = [
            ...(await stepEndOf(run, "done", "completed")),
            ...(await stepEndOf(run, "stuck", "failed")),
            ...(await stepEndOf(run, "dead", "failed")),
        ];
        const approval: ProvFact = { type: "plan_approved", analysisId, runId, threadId, planId, userId: USER, atMs: approvedAtMs };
        const expected = asKept([approval, startOf(run, ["root-1", "root-2"]), ...ends, bodyEndOf(run)]);
        expect(kept.slice(0, 2)).toEqual(expected.slice(0, 2));
        expect(kept.at(-1)).toEqual(expected.at(-1));
        expect(byName(kept)).toEqual(byName(expected));
    });

    it("starts no step before the database keeps the start (scenario: The database is away at the start)", async () => {
        let isAway = true;
        let tries = 0;
        const recorder = keepingRecorder({
            query: rig.pool.query.bind(rig.pool),
            connect: () => {
                tries++;
                return isAway ? Promise.reject(new Error("the database is away")) : rig.pool.connect();
            },
        });
        const run = await launch({ done: "completes" }, { provRecorder: recorder });
        await until("the second try of the start", () => tries === 2);
        expect(run.started).toEqual([]);

        isAway = false;
        expect(await endOf(run)).toBe("SUCCESS");
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept([startOf(run), ...(await stepEndOf(run, "done", "completed")), bodyEndOf(run)]));
    });

    it("goes on when the host refuses the folders, and its start says that they are unknown (scenario: The host does not give the folders)", async () => {
        let questions = 0;
        const view = (): Promise<ProjectView> => (questions++ === 0 ? Promise.reject(new Error("the service restarts")) : Promise.resolve(EMPTY_PROJECT_VIEW));
        const run = await launch({ done: "completes" }, { view });
        expect(await endOf(run)).toBe("SUCCESS");

        expect((await keptFacts(rig.pool, run.analysisId)).at(0)).toEqual(asKept([startOf(run, "unknown")])[0]);
    });

    it("keeps its start with a corrected summary (scenario: A summary that no log takes)", async () => {
        const run = await launch({ done: "completes" }, { planSummary: "half a pair: \ud800" });
        expect(await endOf(run)).toBe("SUCCESS");

        expect((await rowOf(run)).status).toBe("completed");
        const kept = await keptFacts(rig.pool, run.analysisId);
        expect(kept.map(({ gap }) => gap)).toEqual([null, null, null, null]);
        expect(kept.at(0)?.eventId).toBe(`run:${run.runId}/started`);
        expect(JSON.stringify(kept.at(0)?.delta)).toContain("half a pair: \ufffd");
    });

    it("does the same durable operations with a log and with none (scenario: A host with no log runs a plan)", async () => {
        const operationsOf = async (run: RunCase): Promise<(string | undefined)[]> => {
            expect(await endOf(run)).toBe("SUCCESS");
            return (await DBOS.listWorkflowSteps(run.runId))?.map(({ name }) => name) ?? [];
        };
        const [withLog, without] = [await launch({ done: "completes" }), await launch({ done: "completes" }, { provRecorder: undefined })];

        expect(await operationsOf(withLog)).toEqual(await operationsOf(without));
        expect(await keptFacts(rig.pool, without.analysisId)).toEqual([]);
        expect(await statusesOf(without)).toEqual({ done: "completed", synthesis: "skipped" });
    });
});

describe("a run whose end fails one time", () => {
    it("ends with its facts at the next try, because the row and the facts are one transaction (scenario: The facts are not kept)", async () => {
        const statuses: string[] = [];
        const pool = databaseWith(async (statement) => {
            if (!statement.includes("INSERT INTO cortex_prov_events")) return;
            statuses.push((await rowOf(run)).status);
            if (statuses.length === 1) throw new Error("the database is away");
        });
        const run = await launch({ last: "waits" }, { pool });
        run.released.resolve(undefined);
        expect(await endOf(run)).toBe("SUCCESS");

        expect(statuses).toEqual(["running", "running"]);
        expect((await rowOf(run)).status).toBe("completed");
        const facts = [startOf(run), ...(await stepEndOf(run, "last", "completed")), bodyEndOf(run)];
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept(facts));
        expect(run.events.filter(({ type }) => type === "run_completed")).toHaveLength(1);
    });
});

describe("a run whose body fails", () => {
    it.each([
        ["", 0],
        [", also when the first end of its steps fails", 1],
    ])(
        "has a failed end for a step that died, and a canceled one for a step that the end cut%s (scenario: The body of a run fails)",
        async (_when, refused) => {
            let ends = 0;
            const run = await launch(
                { dead: "dies", first: "waits", cut: "waitsForCancel", broken: "completes" },
                {
                    dependsOn: { broken: ["first"] },
                    brokenStep: "broken",
                    pool: databaseWithout((statement) => isStepEnd(statement) && ends++ < refused, REFUSED),
                },
            );
            await until("the end of the dead step", () => run.events.some((event) => event.type === "step_completed" && event.stepId === "dead"));
            await until("the start of the cut step", async () => (await statusesOf(run)).cut === "running");
            run.released.resolve(undefined);
            expect(await endOf(run)).toBe("ERROR");

            expect((await rowOf(run)).status).toBe("partial");
            expect(await statusesOf(run)).toEqual({ dead: "failed", first: "completed", cut: "canceled", broken: "skipped", synthesis: "skipped" });
            const stepEnds = [
                ...(await stepEndOf(run, "dead", "failed")),
                ...(await stepEndOf(run, "first", "completed")),
                ...(await stepEndOf(run, "cut", "canceled")),
            ];
            expect(byName(await keptFacts(rig.pool, run.analysisId))).toEqual(byName(asKept([startOf(run), ...stepEnds, bodyEndOf(run)])));
        },
    );
});

describe("a run whose database is away at its end", () => {
    it("waits for it, and then ends with its facts and one count for each step (scenario: The database is away at the end)", async () => {
        let refusals = 0;
        const capture = captureMetrics();
        const run = await launch({ done: "completes", dead: "dies" }, { pool: databaseWithout((statement) => isStatusWrite(statement) && refusals++ < 12) });
        expect(await endOf(run)).toBe("SUCCESS");
        // The step workflow of this file counts nothing, thus the count is the one of the body.
        const counted = await capture.sums("cortex.step.completed");
        await capture.dispose();
        expect(counted).toEqual([[{ agent_id: "analyst", status: "failed" }, 1]]);

        expect((await rowOf(run)).status).toBe("partial");
        expect(await statusesOf(run)).toEqual({ done: "completed", dead: "failed", synthesis: "skipped" });
        const facts = [startOf(run), ...(await stepEndOf(run, "done", "completed")), ...(await stepEndOf(run, "dead", "failed")), bodyEndOf(run)];
        expect(byName(await keptFacts(rig.pool, run.analysisId))).toEqual(byName(asKept(facts)));
    });

    it("ends at its next try after a refused login whose code no rule knows (scenario: An unknown error at the end)", async () => {
        const refusal = Object.assign(new Error("Couldn't connect to compute node"), { code: "XX000", severity: "ERROR" });
        let refusesLogin = false;
        const pool: Querier & Connectable = {
            query: rig.pool.query.bind(rig.pool),
            connect: () => {
                if (!refusesLogin) return rig.pool.connect();
                refusesLogin = false;
                return Promise.reject(refusal);
            },
        };
        beforeStatusWrite = () => {
            refusesLogin = true;
        };
        const run = await launch({ done: "completes" }, { pool });
        expect(await endOf(run)).toBe("SUCCESS");

        expect(run.logger.records.filter(({ msg }) => msg.includes("ledger write failed")).map(({ level }) => level)).toEqual(["warn"]);
        expect((await rowOf(run)).status).toBe("completed");
        const facts = [startOf(run), ...(await stepEndOf(run, "done", "completed")), bodyEndOf(run)];
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept(facts));
    });

    it("ends at a cancel, and its body then does nothing more (scenario: A cancel while the body waits for the database)", async () => {
        const thirdTry = Promise.withResolvers<undefined>();
        let tries = 0;
        const pool = databaseWithout((statement) => {
            if (!isStatusWrite(statement)) return false;
            if (++tries === 3) thirdTry.resolve(undefined);
            return true;
        });
        const run = await launch({ done: "completes" }, { pool });
        await thirdTry.promise;

        expect((await cancel(run)).finalStatus).toBe("canceled");

        const facts = asKept([startOf(run), ...(await stepEndOf(run, "done", "completed")), await externalEndOf(run, "canceled")]);
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(facts);
        expect(await endOf(run)).toBe("CANCELLED");
        expect(run.events.filter(({ type }) => type === "run_completed")).toEqual([]);
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(facts);
    });
});

describe("a run whose end throws", () => {
    it("does not wait for a defect: the body fails after five tries, and a cancel ends the run (scenario: A defect at the end)", async () => {
        let tries = 0;
        const recorder = keepingRecorder(rig.pool);
        const recordIn = (): never => {
            tries++;
            throw new Error("a defect of the recorder");
        };
        const run = await launch({ done: "completes" }, { provRecorder: { ...recorder, recordIn } });
        expect(await endOf(run)).toBe("ERROR");

        expect(tries).toBe(5);
        expect((await rowOf(run)).status).toBe("running");
        expect((await cancel({ ...run, provRecorder: recorder })).finalStatus).toBe("canceled");
        expect((await keptFacts(rig.pool, run.analysisId)).at(-1)).toEqual(asKept([await externalEndOf(run, "canceled")])[0]);
    });

    it("has five tries for the errors and the throws together (scenario: A defect at the end)", async () => {
        let refusals = 0;
        let throws = 0;
        const pool = databaseWithout((statement) => isStatusWrite(statement) && ++refusals <= 4, REFUSED);
        const recordIn = (): never => {
            throws++;
            throw new Error("a defect of the recorder");
        };
        const run = await launch({ done: "completes" }, { pool, provRecorder: { ...keepingRecorder(rig.pool), recordIn } });
        expect(await endOf(run)).toBe("ERROR");

        expect({ refusals: refusals - throws, throws }).toEqual({ refusals: 4, throws: 1 });
        expect((await rowOf(run)).status).toBe("running");
    });
});

describe("a run whose status write the database refuses for good", () => {
    it("has no end in the log until a cancel ends its row (scenario: A cancel after a failed write)", async () => {
        const run = await launch({ done: "completes", dead: "dies" }, { pool: databaseWithout(isStatusWrite, REFUSED) });
        expect(await endOf(run)).toBe("SUCCESS");

        expect((await rowOf(run)).status).toBe("running");
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept([startOf(run)]));

        expect((await cancel(run)).finalStatus).toBe("partial");

        expect((await rowOf(run)).status).toBe("partial");
        const ends = [...(await stepEndOf(run, "done", "completed")), ...(await stepEndOf(run, "dead", "failed"))];
        const kept = await keptFacts(rig.pool, run.analysisId);
        expect(byName(kept)).toEqual(byName(asKept([startOf(run), ...ends, await externalEndOf(run, "partial")])));
        expect((await cancel(run)).outcome).toBe("already_terminal");
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(kept);
    });
});

describe("a run with a step row that no parse accepts", () => {
    it("ends, and the log gets its start, its end, and one error (scenario: A step row cannot be read)", async () => {
        const pool = databaseWith(async (statement) => {
            if (isStatusWrite(statement))
                await rig.pool.query("UPDATE cortex_step_executions SET status = 'odd' WHERE run_id = $1 AND step_id = 'done'", [run.runId]);
        });
        const run = await launch({ done: "waits" }, { pool });
        run.released.resolve(undefined);
        expect(await endOf(run)).toBe("SUCCESS");

        expect((await rowOf(run)).status).toBe("completed");
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept([startOf(run), bodyEndOf(run)]));
        expect(run.logger.records.filter(({ level, msg }) => level === "error" && msg.includes("provenance log"))).toHaveLength(1);
    });
});

describe("a run that a person cancels", () => {
    it("has the end of the cut step and one end from outside (scenario: A person cancels a run)", async () => {
        const run = await launch({ cut: "waits" });
        await until("the start of the step", async () => (await statusesOf(run)).cut === "running");

        expect((await cancel(run)).finalStatus).toBe("canceled");

        const facts = [startOf(run), ...(await stepEndOf(run, "cut", "canceled")), await externalEndOf(run, "canceled")];
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept(facts));
        run.released.resolve(undefined);
        expect(await endOf(run)).toBe("CANCELLED");
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept(facts));
    });

    it("is still active after a stop that cannot end its steps, and a second stop ends the two (scenario: A stop that does not end the run)", async () => {
        const run = await launch({ cut: "waits" });
        await until("the start of the step", async () => (await statusesOf(run)).cut === "running");
        await rig.pool.query(`
            CREATE FUNCTION refuse_step_end() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no step ends'; END $$;
            CREATE TRIGGER refuse_step_end BEFORE UPDATE ON cortex_step_executions FOR EACH ROW EXECUTE FUNCTION refuse_step_end();`);
        const work = createWork({
            pool: rig.pool,
            runAuthorizer: createLocalRunAuthorizer(),
            stopTurn: () => Promise.reject(new Error("no turn stops here")),
            runCanceler: cancelerOf(run),
        });

        await expect(work.stop(sessionOf(run), run.runId)).rejects.toThrow("did not end");
        expect((await work.list(run.analysisId)).map(({ workId }) => workId)).toEqual([run.runId]);
        expect((await statusesOf(run)).cut).toBe("running");
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept([startOf(run)]));

        await rig.pool.query("DROP TRIGGER refuse_step_end ON cortex_step_executions");
        expect(await work.stop(sessionOf(run), run.runId)).toMatchObject({ kind: "stopped" });
        expect(await endOf(run)).toBe("CANCELLED");
        expect((await rowOf(run)).status).toBe("canceled");
        expect((await statusesOf(run)).cut).toBe("canceled");
        const facts = [startOf(run), ...(await stepEndOf(run, "cut", "canceled")), await externalEndOf(run, "canceled")];
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept(facts));
    });

    it("has a start from its row when its body did not start (scenario: A cancel before the start)", async () => {
        const hold = Promise.withResolvers<undefined>();
        const run = await launch({ never: "completes" }, { hold: hold.promise });

        expect((await cancel(run)).finalStatus).toBe("canceled");
        hold.resolve(undefined);

        expect(await endOf(run)).toBe("CANCELLED");
        expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept([await startOfRow(run), await externalEndOf(run, "canceled")]));
    });

    it.each(["body", "cancel"] as const)(
        "has one end, the one of the %s, when that one comes first and the two wait for the row (scenario: A cancel and the end of the body at one time)",
        async (first) => {
            const [atItsEnd, mayEnd] = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
            // The lock of the row is the first statement of the end of the body.
            const pool = databaseWith(async (statement) => {
                if (!statement.includes("FROM cortex_runs WHERE run_id = $1 AND analysis_id = $2 FOR NO KEY UPDATE")) return;
                atItsEnd.resolve(undefined);
                await mayEnd.promise;
            });
            const run = await launch({ last: "completes" }, { pool });
            await atItsEnd.promise;
            const { client, pid } = await begin(rig.pool);
            try {
                await client.query("SELECT 1 FROM cortex_runs WHERE run_id = $1 FOR UPDATE", [run.runId]);
                if (first === "body") {
                    mayEnd.resolve(undefined);
                    await blockedBehind(rig.pool, pid, 1);
                }
                const canceled = cancel(run);
                await blockedBehind(rig.pool, pid, first === "body" ? 2 : 1);
                mayEnd.resolve(undefined);
                await blockedBehind(rig.pool, pid, 2);
                await client.query("COMMIT");

                const status = first === "body" ? "completed" : "canceled";
                expect((await canceled).finalStatus).toBe(status);
                expect(await endOf(run)).toBe("CANCELLED");
                expect((await rowOf(run)).status).toBe(status);
                const end = first === "body" ? bodyEndOf(run) : await externalEndOf(run, "canceled");
                const facts = [startOf(run), ...(await stepEndOf(run, "last", "completed")), end];
                expect(await keptFacts(rig.pool, run.analysisId)).toEqual(asKept(facts));
            } finally {
                client.release(true);
            }
        },
    );
});
