import { RunSetupSnapshotSchema } from "../../catalog/snapshot.js";
/**
 * execute_analysis tool — unit-level coverage for the validation gate and the
 * dedup recovery contract. The Postgres-testcontainer end-to-end coverage
 * (task 3.5) is exercised once the full executeAnalysis dep bundle is wired
 * at boot; here we drive the tool with a fake `Pool` and a fake registered
 * workflow function to keep the assertion surface focused.
 */

import { errorOf } from "../../lib/thrown.js";
import { textOf } from "../../lib/unknown-text.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { err, errAsync, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";
import { Pool, type QueryConfig, type QueryResultRow } from "pg";
import type { Querier } from "../../state/db.js";
import type { Connectable } from "../../lib/db-result.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";

/** A `fetch` test double: the callable plus the `preconnect` member that `typeof fetch` carries. */
function fetchDouble(run: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
    return Object.assign(run, { preconnect: fetch.preconnect });
}

/** The stored ad-hoc plan, parsed out of the state layer's `unknown` payload; a drifted shape fails the test. */
function storedAdHocPlan(stored: unknown): { steps: Array<{ packages: string[]; caveats?: string[] }> } {
    return z.object({ steps: z.array(z.object({ packages: z.array(z.string()), caveats: z.array(z.string()).optional() })) }).parse(stored);
}

/** The workflow input the launcher captured, parsed off the seam's abstract element; a drifted shape fails the test. */
function launchedInput(stored: unknown): {
    steps: Array<{ id: string; depends_on: string[] }>;
    agentByStepId: Record<string, string>;
    synthesisEnabled: boolean;
    planSummary: string;
    planStepById: Record<string, { question: string; acceptance_criteria: string[] }>;
} {
    return z
        .object({
            steps: z.array(z.object({ id: z.string(), depends_on: z.array(z.string()) })),
            agentByStepId: z.record(z.string(), z.string()),
            synthesisEnabled: z.boolean(),
            planSummary: z.string(),
            planStepById: z.record(z.string(), z.object({ question: z.string(), acceptance_criteria: z.array(z.string()) })),
        })
        .parse(stored);
}

import type { RequestSession } from "../../auth/types.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AuthorizedRun, AuthorizeRunInput, RunAuthorizer } from "../../execution/run-authorizer.js";
import { buildCustomTemplateVersion } from "../../catalog/template-files.js";
import type { GateFailure } from "../../lib/hooks.js";
import type { RunLauncher } from "../../execution/run-launcher.js";
import type { ExtendAnalysisFarm } from "../../sandbox/types.js";
import type { ToolContext } from "../define-tool.js";
import { awaitOk } from "../../lib/test/result-assert.js";
import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { COMMIT_UNANSWERED, noDeadRun, recordingRunLauncher, START_REFUSED, type RecordedLaunch } from "../../__tests__/setup/run-launcher.js";
import { runAgentHandleOf } from "../../agents/run-agent.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { runAgentOfRun, runAgentThreadIdOf } from "../../state/agent-instances.js";
import { insertRun, lockForLaunch, queryRun, queryNewestPlanRun, updateRunStatus, upsertAnalysis, upsertPlan } from "../../state/index.js";
import {
    PlanAgentUnavailableError,
    PlanMalformedError,
    PlanNotFoundError,
    PlanPackagesMissingError,
    PlanValidationError,
    buildAdHocPlan,
    type AdHocStep,
    createExecuteAnalysisTool,
    launchPlanRun,
    launchRetryPlanRun,
    type LaunchPlanRunDeps,
} from "../execute-analysis.js";
import { presentAt, presentGet } from "../../lib/present.js";
import { createCallLock } from "../../loop/call-lock.js";
import { plannerCatalogOf, type PlannerAgentMeta } from "../../agents/sandbox-catalog.js";
import type { CatalogServices } from "../../catalog/equip.js";
import { createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS } from "../../catalog/memory.js";
import { resolveCatalog } from "../../catalog/resolve.js";
import type { AgentCatalog } from "../../catalog/types.js";

/** The catalog services over a catalog that holds the built-in agents only. */
const BUILTIN_CATALOG = createInMemoryCatalog();
const SERVICES: CatalogServices = testCatalogServices(BUILTIN_CATALOG);

async function executorsOf(catalog: AgentCatalog): Promise<readonly PlannerAgentMeta[]> {
    return plannerCatalogOf(await resolveCatalog(catalog));
}

const EXECUTORS = await executorsOf(BUILTIN_CATALOG);

/** A catalog whose custom template `my-de` exists, and that the person of the launch cannot use. */
const UNSHARED_TEMPLATE_CATALOG = createInMemoryCatalog({
    templates: {
        list: () => Promise.resolve([]),
        get: () => Promise.resolve({ kind: "not_shared", name: "my-de", owner: "Ada Lovelace" }),
    },
});

const MY_DE_BUILD = buildCustomTemplateVersion({
    version: 1,
    templateMarkdown: "---\nname: my-de\ndescription: DE.\nparameters: []\n---\n",
    files: { "run.R": "x <- 1\n" },
});
if (!MY_DE_BUILD.ok) throw new Error(JSON.stringify(MY_DE_BUILD.gaps));
const MY_DE_TEMPLATE = MY_DE_BUILD.template;

/** A catalog whose custom template `my-de@1` has the version id `tv-1`. */
const VERSIONED_TEMPLATE_CATALOG = createInMemoryCatalog({
    templates: {
        list: () => Promise.resolve([]),
        get: () => Promise.resolve({ ...MY_DE_TEMPLATE, versionId: "tv-1" }),
    },
});

/** A catalog with one custom executor beside the built-in agents, and the drug analyst turned off. */
const CUSTOM_CATALOG = createInMemoryCatalog({
    agents: [
        {
            kind: "custom",
            enabled: true,
            definition: {
                id: "flow-cytometry",
                name: "Flow cytometry",
                role: "executor",
                description: "The gating and the population statistics of flow cytometry data.",
                prompt: "You analyze flow cytometry data.",
                connectors: [],
                mcp: [],
                skills: [],
            },
        },
        { kind: "builtin", id: "drug-analyst", enabled: false, add: {}, remove: {} },
    ],
});

/** The tool over the built-in executors, unless the test gives its own services and executors. */
function executeAnalysisTool(
    deps: Omit<Parameters<typeof createExecuteAnalysisTool>[0], "services" | "runModels" | "endDeadRun"> & { services?: CatalogServices },
    executors: readonly PlannerAgentMeta[] = EXECUTORS,
): ReturnType<typeof createExecuteAnalysisTool> {
    return createExecuteAnalysisTool({ services: SERVICES, runModels: TEST_RUN_MODELS, endDeadRun: noDeadRun, ...deps }, executors);
}

/** Records launches; never reaches the durability engine. */
/** Wait until a transaction of this database waits for a lock. */
async function untilALockWaits(pool: Pool): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        const { rows } = await pool.query<{ waits: boolean }>(
            `SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS waits`,
        );
        if (rows[0]?.waits === true) return;
        await sleep(20);
    }
    throw new Error("no transaction waited for a lock");
}

function fakeLauncher(
    pool: Connectable,
    opts: { failsToStart?: boolean; losesTheAnswer?: boolean } = {},
): { launcher: RunLauncher; launches: readonly RecordedLaunch[] } {
    const { runLauncher, launches } = recordingRunLauncher(pool, opts);
    return { launcher: runLauncher, launches };
}

/** Authorizer that succeeds and records revoke reasons. */
function recordingAuthorizer(): {
    authorizer: RunAuthorizer;
    revokes: string[];
    inputs: AuthorizeRunInput[];
} {
    const revokes: string[] = [];
    const inputs: AuthorizeRunInput[] = [];
    const authorizer: RunAuthorizer = {
        authorize: (input) => {
            inputs.push(input);
            return okAsync<AuthorizedRun, GateFailure>({
                runSession: {
                    identity: { user: "u-1", org: "org-1" },
                    scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
                    provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                    runFrame: { runId: "run-test" },
                    auth: makeLocalAuth(),
                },
                mandateId: `mandate-${inputs.length}`,
            });
        },
        revoke: (_runSession, reason) => {
            revokes.push(reason);
            return okAsync(undefined);
        },
        revokeByMandateId: () => okAsync(undefined),
        suspend: () => okAsync(undefined),
        renew: () => okAsync(undefined),
    };
    return { authorizer, revokes, inputs };
}

/** None of these unit tests reach authorization — the validation/dedup paths
 * all return or throw first, so a throw-on-call authorizer is the assertion. */
const throwingAuthorizer: RunAuthorizer = {
    authorize: () => {
        throw new Error("authorize should not be reached in this test");
    },
    revoke: () => okAsync(undefined),
    revokeByMandateId: () => okAsync(undefined),
    suspend: () => okAsync(undefined),
    renew: () => okAsync(undefined),
};

const ANALYSIS_ID = "analysis-test-1";
const PLAN_ID = "pln-deadbeef";

type Row = Record<string, unknown>;

function fakePool(rowsByPrefix: Record<string, Row[]>): {
    pool: Pool;
    queries: Array<{ text: string; values: unknown[] }>;
} {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const query = (q: { text: string; values?: unknown[] } | string, params?: unknown[]) => {
        const text = typeof q === "string" ? q : q.text;
        queries.push({ text, values: typeof q === "string" ? (params ?? []) : (q.values ?? []) });
        // A plan that the pool gives to a read also has a row to lock.
        if (text.includes("SELECT 1 FROM cortex_plans")) return Promise.resolve({ rows: rowsByPrefix["SELECT p.plan FROM cortex_plans"] ?? [] });
        for (const prefix of Object.keys(rowsByPrefix)) {
            if (text.includes(prefix)) {
                const rows = presentGet(rowsByPrefix, prefix);
                return Promise.resolve({ rows, rowCount: rows.length });
            }
        }
        return Promise.resolve({ rows: [] });
    };
    const connect = () => Promise.resolve({ query, release: () => {} });
    // A real `Pool` whose `query` and `connect` the fake overrides; the own properties win at runtime.
    return { pool: Object.assign(new Pool(), { query, connect }), queries };
}

/** The tool over one fake pool, with a launcher whose workflow body the test provides. */
function toolWithWorkflow(
    pool: Parameters<typeof createExecuteAnalysisTool>[0]["pool"],
    executeAnalysisWorkflow: NonNullable<Parameters<typeof createExecuteAnalysisTool>[0]["executeAnalysisWorkflow"]>,
): ReturnType<typeof createExecuteAnalysisTool> {
    return executeAnalysisTool({
        pool,
        runLauncher: fakeLauncher(pool).launcher,
        runAuthorizer: throwingAuthorizer,
        executeAnalysisWorkflow,
    });
}

function fakeContext(invocationId = "tool-call-1", emitted: unknown[] = []): ToolContext {
    const session: RequestSession = {
        identity: { user: "user-1", org: "org-1" },
        scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1", threadId: "thread-1" },
        provenance: { agentId: "conversation-agent", callPath: [] },
        auth: makeLocalAuth(),
    };
    return {
        by: { model: "test-model" },
        session,
        invocationId,
        signal: new AbortController().signal,
        callLock: createCallLock(),
        emit: (part) => {
            emitted.push(part);

            return Promise.resolve();
        },
    };
}

function statefulAdHocPool(): { pool: Pool; plans: Map<string, unknown>; runs: Map<string, Row> } {
    const plans = new Map<string, unknown>();
    const runs = new Map<string, Row>();
    // A transaction of the reservation sends its statements as text with values, and the reads send a config.
    const query = (config: string | { text: string; values?: unknown[] }, positional?: unknown[]) => {
        const q = typeof config === "string" ? { text: config, values: positional } : config;
        const values = q.values ?? [];
        if (q.text.includes("SELECT p.plan FROM cortex_plans")) {
            const plan = plans.get(textOf(values[0]));
            return Promise.resolve({ rows: plan === undefined ? [] : [{ plan }], rowCount: plan === undefined ? 0 : 1 });
        }
        if (q.text.includes("SELECT 1 FROM cortex_plans")) return Promise.resolve({ rows: plans.has(textOf(values[0])) ? [{}] : [] });
        if (q.text.includes("INSERT INTO cortex_plans")) {
            const planId = textOf(values[0]);
            if (!plans.has(planId)) plans.set(planId, parseJsonAs(textOf(values[2]), z.json()));
            return Promise.resolve({ rows: [], rowCount: 1 });
        }
        if (q.text.includes("INSERT INTO cortex_runs")) {
            const runId = textOf(values[0]);
            const row = {
                run_id: runId,
                analysis_id: textOf(values[1]),
                thread_id: values[2] ?? null,
                workflow_name: textOf(values[3]),
                status: "running",
                started_at: textOf(values[4]),
                completed_at: null,
                error: null,
                synthesis_status: null,
                synthesis_reason: null,
                parts: null,
                mandate_id: null,
                plan_id: values[5] ?? null,
                user_id: values[7] ?? null,
            };
            runs.set(runId, row);
            return Promise.resolve({ rows: [{ run_id: runId }], rowCount: 1 });
        }
        if (q.text.includes("FROM cortex_runs") && q.text.includes("WHERE run_id = $1")) {
            const row = runs.get(textOf(values[0]));
            return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
        }
        if (q.text.includes("UPDATE cortex_runs")) return Promise.resolve({ rows: [], rowCount: 1 });
        // No persisted data profile.
        return Promise.resolve({ rows: [], rowCount: 0 });
    };
    const connect = () => Promise.resolve({ query, release: () => {} });
    return { pool: Object.assign(new Pool(), { query, connect }), plans, runs };
}

function setEnv(): void {
    process.env.DB_PG_HOST = "localhost";
    process.env.DB_PG_NAME = "cortex";
    process.env.DB_PG_USER = "cortex";
    process.env.DB_PG_PASSWORD = "dev";
    process.env.ARTIFACT_STORE_API_URL = "http://artifact-store.test";
    process.env.DEV_SERVICE_IDENTITY = "test-svc";
}

function makeStep(id: string, deps: string[] = []) {
    return {
        id,
        name: `Step ${id}`,
        track: "test",
        step_type: "analysis",
        question: `do ${id}`,
        acceptance_criteria: ["completes"],
        depends_on: deps,
        agent: "analyst",
        maxSteps: 30,
    };
}

const validPlan = {
    analytical_narrative: "test plan",
    steps: [makeStep("step-a")],
    created_at: "2026-01-01T00:00:00Z",
};

/** The title of each ad hoc launch of this file. */
const AD_HOC_TITLE = "Ad hoc test run";

describe("createExecuteAnalysisTool plan mode", () => {
    it("exposes one flat refined schema with mode, planId, request, agent, and packages", () => {
        const tool = executeAnalysisTool({
            pool: new Pool(),
            runLauncher: fakeLauncher(new Pool()).launcher,
            runAuthorizer: throwingAuthorizer,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("unused"));
            },
        });

        expect(Object.keys(parseUnknownRecord(tool.jsonSchema.properties) ?? {}).sort()).toEqual(["agent", "mode", "packages", "planId", "request", "title"]);
        expect(tool.inputSchema.safeParse({ mode: "plan", planId: PLAN_ID }).success).toBe(true);
        expect(tool.inputSchema.safeParse({ mode: "adhoc", title: AD_HOC_TITLE, request: "Compute this" }).success).toBe(true);
        expect(tool.inputSchema.safeParse({ mode: "plan", request: "wrong" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ mode: "adhoc", planId: PLAN_ID, request: "wrong" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ mode: "adhoc", request: "Compute this" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ mode: "plan", planId: PLAN_ID, title: "A title" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ mode: "adhoc", title: "x".repeat(81), request: "Compute this" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ mode: "adhoc", title: "x".repeat(80), request: "Compute this" }).success).toBe(true);
        expect(tool.inputSchema.safeParse({ mode: "adhoc", title: "   ", request: "Compute this" }).success).toBe(false);
        expect(tool.inputSchema.safeParse({ mode: "adhoc", title: ` ${"x".repeat(80)} `, request: "Compute this" })).toMatchObject({
            success: true,
            data: { title: "x".repeat(80) },
        });
    });

    it("throws PlanNotFoundError when no row matches the (analysis, plan) tuple", async () => {
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [],
        });
        const tool = toolWithWorkflow(pool, () => {
            return Promise.reject(new Error("should not be called"));
        });
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toBeInstanceOf(PlanNotFoundError);
    });

    it("throws PlanValidationError without dispatching the workflow when the DAG has a cycle", async () => {
        const cyclic = {
            ...validPlan,
            steps: [makeStep("a", ["b"]), makeStep("b", ["a"])],
        };
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: cyclic }],
        });
        let dispatched = false;
        const tool = toolWithWorkflow(pool, () => {
            dispatched = true;
            return Promise.resolve({
                runId: "x",
                workflowId: "x",
                status: "completed",
                completedSteps: [],
                failedSteps: [],
                canceledSteps: [],
            });
        });
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toBeInstanceOf(PlanValidationError);
        expect(dispatched).toBe(false);
    });

    it("dedup pre-check returns the existing runId without minting", async () => {
        setEnv();
        const { pool, queries } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: validPlan }],
            // Only the read of the active run finds a row: the call holds no run of its own.
            "AND status = 'running'": [
                {
                    run_id: "r-existing",
                    analysis_id: ANALYSIS_ID,
                    plan_id: PLAN_ID,
                    workflow_name: "executeAnalysis",
                    status: "running",
                    started_at: "2026-05-01T00:00:00Z",
                    completed_at: null,
                    error: null,
                    parts: null,
                    mandate_id: "jti-existing",
                },
            ],
        });
        let mintCalls = 0;
        // Saved and restored below: a stub left in place would answer every
        // later test file's request from this one's fixture.
        const realFetch = globalThis.fetch;
        globalThis.fetch = fetchDouble(() => {
            mintCalls++;
            return Promise.resolve(
                new Response("{}", {
                    status: 200,
                    headers: { "content-type": "application/json" },
                }),
            );
        });

        let dispatched = false;
        const tool = toolWithWorkflow(pool, () => {
            dispatched = true;
            return Promise.resolve({
                runId: "x",
                workflowId: "x",
                status: "completed",
                completedSteps: [],
                failedSteps: [],
                canceledSteps: [],
            });
        });
        try {
            const result = (await tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext()))._unsafeUnwrap();
            expect(result).toMatchObject({ runId: "r-existing", status: "in_progress" });
            expect(mintCalls).toBe(0);
            expect(dispatched).toBe(false);
            // The dedup pre-check read cortex_runs, and nothing reserved a run.
            expect(queries.some((q) => q.text.includes("FROM cortex_runs"))).toBe(true);
            expect(queries.some((q) => q.text.includes("INSERT INTO cortex_runs"))).toBe(false);
        } finally {
            globalThis.fetch = realFetch;
        }
    });

    it("gives the reason of the host and writes no run when the authorization gate refuses", async () => {
        setEnv();
        const { pool, queries } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: validPlan }],
        });
        const failingAuthorizer: RunAuthorizer = {
            authorize: () => errAsync({ reason: "mint refused", suspend: false }),
            revoke: () => okAsync(undefined),
            revokeByMandateId: () => okAsync(undefined),
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        };
        const tool = executeAnalysisTool({
            pool,
            runLauncher: fakeLauncher(pool).launcher,
            runAuthorizer: failingAuthorizer,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("workflow must not start after a failed authorization"));
            },
        });

        const result = await tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext());

        const refusal = result._unsafeUnwrapErr();
        expect(refusal).toMatchObject({ retryable: false });
        expect(refusal.error).toContain("mint refused");
        expect(queries.some((q) => q.text.includes("INSERT INTO cortex_runs"))).toBe(false);
    });

    it("gives the reason of the host, writes no run, and marks no analysis, when the gate refuses with the suspend flag", async () => {
        setEnv();
        const { pool, queries } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: validPlan }],
        });
        const suspendingAuthorizer: RunAuthorizer = {
            authorize: () => errAsync({ reason: "no_funds", suspend: true }),
            revoke: () => okAsync(undefined),
            revokeByMandateId: () => okAsync(undefined),
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        };
        const tool = executeAnalysisTool({
            pool,
            runLauncher: fakeLauncher(pool).launcher,
            runAuthorizer: suspendingAuthorizer,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("workflow must not start after a refused authorization"));
            },
        });

        const result = await tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext());

        expect(result._unsafeUnwrapErr()).toEqual({ error: "The host refused the run: no_funds", retryable: false });
        expect(queries.some((q) => q.text.includes("INSERT INTO cortex_runs"))).toBe(false);
        expect(queries.some((q) => q.text.includes("cortex_analysis_state") && q.text.includes("UPDATE"))).toBe(false);
    });

    it("launches the run through the RunLauncher and returns the runId", async () => {
        setEnv();
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: validPlan }],
        });
        const { authorizer, revokes } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: authorizer,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("the tool launches via the seam, never calls directly"));
            },
        });

        const result = (await tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext()))._unsafeUnwrap();

        expect(launches).toHaveLength(1);
        expect(presentAt(launches, 0).workflowId).toBe(result.runId);
        expect(result.status).toBe("in_progress");
        expect(result.agent).toBe(runAgentHandleOf(result.runId));
        expect(revokes).toHaveLength(0);
    });

    it("carries each step's plan DATA into the workflow input — the seed is composed later, at dispatch", async () => {
        setEnv();
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: validPlan }],
        });
        const { authorizer } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: authorizer,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("the tool launches via the seam, never calls directly"));
            },
        });

        await awaitOk(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext()));

        const workflowInput = launchedInput(launches[0]?.input);
        expect(presentGet(workflowInput.planStepById, "step-a").question).toBe("do step-a");
        expect(presentGet(workflowInput.planStepById, "step-a").acceptance_criteria).toEqual(["completes"]);
        // No pre-rendered prompt string is frozen into the durable input.
        expect(workflowInput).not.toHaveProperty("promptByStepId");
    });

    it("revokes the authorization when the launch fails", async () => {
        setEnv();
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: validPlan }],
        });
        const { authorizer, revokes } = recordingAuthorizer();
        const { launcher } = fakeLauncher(pool, { failsToStart: true });
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: authorizer,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("unused"));
            },
        });

        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toThrow("The run did not start");

        expect(revokes).toEqual(["run-not-started"]);
    });
});

describe("createExecuteAnalysisTool ad hoc mode", () => {
    it("persists one step on the analyst, disables synthesis, and a redelivery after the end of the run gives the run and launches nothing", async () => {
        const { pool, plans, runs } = statefulAdHocPool();
        const { authorizer } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        const emitted: unknown[] = [];
        const tool = executeAnalysisTool({
            pool,
            runAuthorizer: authorizer,
            runLauncher: launcher,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("launch seam should be used"));
            },
        });

        const first = (
            await tool.execute(
                { mode: "adhoc", title: AD_HOC_TITLE, request: "Compare marker expression between these clusters" },
                fakeContext("call-adhoc-1", emitted),
            )
        )._unsafeUnwrap();
        // Simulate a terminal DBOS outcome. A duplicate tool delivery must still return this exact run, and a run that
        // ended takes no new dispatch.
        presentGet(runs, first.runId, "the launched run").status = "completed";
        const replay = (
            await tool.execute(
                { mode: "adhoc", title: AD_HOC_TITLE, request: "Compare marker expression between these clusters" },
                fakeContext("call-adhoc-1", emitted),
            )
        )._unsafeUnwrap();

        expect(replay.runId).toBe(first.runId);
        expect(launches.map((launch) => launch.workflowId)).toEqual([first.runId]);
        expect(launchedInput(launches[0]?.input).steps).toEqual([{ id: "T1S1", depends_on: [] }]);
        expect(launchedInput(launches[0]?.input).agentByStepId).toEqual({ T1S1: "analyst" });
        expect(launchedInput(launches[0]?.input).synthesisEnabled).toBe(true);
        expect(launchedInput(launches[0]?.input).planSummary).toBe(AD_HOC_TITLE);
        expect(plans.size).toBe(1);
        expect(emitted).toHaveLength(2);
    });

    it("records the user of the launching session on the run row", async () => {
        const { pool, runs } = statefulAdHocPool();
        const tool = executeAnalysisTool({
            pool,
            runAuthorizer: recordingAuthorizer().authorizer,
            runLauncher: fakeLauncher(pool).launcher,
            executeAnalysisWorkflow: () => Promise.reject(new Error("launch seam should be used")),
        });

        const launched = (
            await tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request: "Compare marker expression between these clusters" }, fakeContext("call-person"))
        )._unsafeUnwrap();

        expect(presentGet(runs, launched.runId, "the launched run").user_id).toBe("user-1");
    });

    it("refuses a launch whose scope holds a refused id, and reserves no run", async () => {
        const { pool, runs } = statefulAdHocPool();
        const tool = executeAnalysisTool({
            pool,
            runAuthorizer: recordingAuthorizer().authorizer,
            runLauncher: fakeLauncher(pool).launcher,
            executeAnalysisWorkflow: () => Promise.reject(new Error("launch seam should be used")),
        });
        const context = fakeContext("call-refused");
        const refused = { ...context, session: { ...context.session, scope: { kind: "analysis" as const, analysisId: ANALYSIS_ID, projectId: "../p2" } } };

        await expect(
            tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request: "Compare marker expression between these clusters" }, refused),
        ).rejects.toThrow("The run was refused: the projectId of the scope is not a safe id.");
        expect(runs.size).toBe(0);
    });

    it("runs the named agent, and treats a deliberate identical re-call with a new tool invocation id as a new run", async () => {
        const { pool } = statefulAdHocPool();
        const { authorizer } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runAuthorizer: authorizer,
            runLauncher: launcher,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("launch seam should be used"));
            },
        });
        const request = "Calculate descriptors for the supplied compounds";

        const first = (await tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request, agent: "drug-analyst" }, fakeContext("call-1")))._unsafeUnwrap();
        const second = (await tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request, agent: "drug-analyst" }, fakeContext("call-2")))._unsafeUnwrap();

        expect(second.runId).not.toBe(first.runId);
        expect(launches).toHaveLength(2);
        expect(launchedInput(launches[0]?.input).agentByStepId).toEqual({ T1S1: "drug-analyst" });
    });

    it("links the packages of the tool input before the launch", async () => {
        const { pool } = statefulAdHocPool();
        const { authorizer } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        const seamCalls: Array<{ analysisId: string; queries: Array<{ spelling: string; track?: string }> }> = [];
        const tool = executeAnalysisTool({
            pool,
            runAuthorizer: authorizer,
            runLauncher: launcher,
            extendAnalysisFarm: (analysisId, queries) => {
                seamCalls.push({ analysisId, queries: [...queries] });
                return okAsync(queries.map((q) => ({ kind: "linked" as const, spelling: q.spelling, version: "1.0.0" })));
            },
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("launch seam should be used"));
            },
        });

        const result = (
            await tool.execute(
                {
                    mode: "adhoc",
                    title: "Cluster marker comparison",
                    request: "Cluster these cells and score the markers",
                    packages: ["scanpy", "python:igraph"],
                },
                fakeContext("call-adhoc-packages"),
            )
        )._unsafeUnwrap();

        expect(seamCalls).toHaveLength(1);
        expect(presentAt(seamCalls, 0).analysisId).toBe(ANALYSIS_ID);
        expect(presentAt(seamCalls, 0).queries).toEqual([{ spelling: "scanpy" }, { spelling: "igraph", track: "python" }]);
        expect(launches).toHaveLength(1);
        expect(result.status).toBe("in_progress");
    });

    it("a bare both-track name refuses the launch with the two prefixed forms, and no run reserves", async () => {
        const { pool, runs } = statefulAdHocPool();
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runAuthorizer: throwingAuthorizer,
            runLauncher: launcher,
            extendAnalysisFarm: (_analysisId, queries) =>
                okAsync(
                    queries.map((q) => ({
                        kind: "collision" as const,
                        spelling: q.spelling,
                        storeDirs: ["python-dir", "r-dir"] as const,
                    })),
                ),
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("should not be called"));
            },
        });
        const request = "Fit a gradient boosting model on these features";

        await expect(
            tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request, packages: ["xgboost"] }, fakeContext("call-adhoc-collision-1")),
        ).rejects.toThrow(PlanPackagesMissingError);
        await expect(
            tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request, packages: ["xgboost"] }, fakeContext("call-adhoc-collision-2")),
        ).rejects.toThrow("python:xgboost");
        await expect(
            tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request, packages: ["xgboost"] }, fakeContext("call-adhoc-collision-3")),
        ).rejects.toThrow("r:xgboost");
        expect(launches).toHaveLength(0);
        expect(runs.size).toBe(0);
    });

    it("stores an empty package list and its caveat when the input names no package", async () => {
        const { pool, plans } = statefulAdHocPool();
        const { authorizer } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        let seamCalled = false;
        const tool = executeAnalysisTool({
            pool,
            runAuthorizer: authorizer,
            runLauncher: launcher,
            extendAnalysisFarm: () => {
                seamCalled = true;
                return okAsync([]);
            },
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("launch seam should be used"));
            },
        });

        (
            await tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request: "Summarize the staged table" }, fakeContext("call-adhoc-no-packages"))
        )._unsafeUnwrap();

        const stored = storedAdHocPlan([...plans.values()][0]);
        expect(presentAt(stored.steps, 0).packages).toEqual([]);
        // The step agent must learn that nothing was linked for it, because the
        // link pass is silent when a step declares no package.
        expect(presentAt(stored.steps, 0).caveats).toEqual([expect.stringContaining("declares no packages")]);
        expect(seamCalled).toBe(false);
        expect(launches).toHaveLength(1);
    });
});

describe("the input of execute_analysis", () => {
    const tool = executeAnalysisTool({
        pool: statefulAdHocPool().pool,
        runAuthorizer: throwingAuthorizer,
        runLauncher: fakeLauncher(new Pool()).launcher,
        executeAnalysisWorkflow: () => Promise.reject(new Error("should not be called")),
    });

    it("accepts an ad hoc input with no agent, or with the drug analyst", () => {
        expect(tool.inputSchema.safeParse({ mode: "adhoc", title: AD_HOC_TITLE, request: "Compare the clusters" }).success).toBe(true);
        expect(
            tool.inputSchema.safeParse({
                mode: "adhoc",
                title: "Cluster marker comparison",
                request: "Fit the exposure",
                agent: "drug-analyst",
                packages: ["pkpy"],
            }).success,
        ).toBe(true);
    });

    it("lists each executor of the catalog, a custom one too, and no agent that the catalog turned off", async () => {
        const custom = executeAnalysisTool(
            {
                pool: statefulAdHocPool().pool,
                services: testCatalogServices(CUSTOM_CATALOG),
                runAuthorizer: throwingAuthorizer,
                runLauncher: fakeLauncher(new Pool()).launcher,
                executeAnalysisWorkflow: () => Promise.reject(new Error("should not be called")),
            },
            await executorsOf(CUSTOM_CATALOG),
        );

        expect(custom.inputSchema.safeParse({ mode: "adhoc", title: AD_HOC_TITLE, request: "Gate the T cells", agent: "flow-cytometry" }).success).toBe(true);
        expect(custom.inputSchema.safeParse({ mode: "adhoc", title: AD_HOC_TITLE, request: "Fit the exposure", agent: "drug-analyst" }).success).toBe(false);
        expect(custom.description).not.toContain("drug-analyst");
        expect(JSON.stringify(custom.jsonSchema)).toContain("flow-cytometry");
    });

    it("refuses an unknown agent, and an agent or packages in plan mode", () => {
        const refused = [
            { mode: "adhoc", title: AD_HOC_TITLE, request: "Compare the clusters", agent: "single-cell" },
            { mode: "plan", planId: PLAN_ID, agent: "analyst" },
            { mode: "plan", planId: PLAN_ID, packages: ["scanpy"] },
        ];
        expect(refused.map((input) => tool.inputSchema.safeParse(input).success)).toEqual([false, false, false]);
    });
});

describe("buildAdHocPlan", () => {
    const route: AdHocStep = {
        agentId: "analyst",
        packages: [],
        droppedPackages: [],
    };
    const CREATED_AT = "2026-01-01T00:00:00Z";

    it("takes the title of the input, not the request", () => {
        const plan = buildAdHocPlan({ request: "User request (verbatim): compare the clusters", title: "Cluster  comparison\n" }, route, CREATED_AT);

        expect(plan.title).toBe("Cluster comparison");
        expect(presentAt(plan.steps, 0).question).toBe("User request (verbatim): compare the clusters");
    });

    it("writes the validated packages onto the one step", () => {
        const plan = buildAdHocPlan(
            { request: "Compare the clusters", title: "Cluster comparison" },
            { ...route, packages: ["scanpy", "r:Seurat"] },
            CREATED_AT,
        );

        expect(presentAt(plan.steps, 0).packages).toEqual(["scanpy", "r:Seurat"]);
        expect(presentAt(plan.steps, 0).caveats).toBeUndefined();
    });

    it("names each dropped entry with its reason", () => {
        const plan = buildAdHocPlan(
            { request: "Compare the clusters", title: "Cluster comparison" },
            {
                ...route,
                packages: ["scanpy"],
                droppedPackages: [
                    { entry: "./wheels/mofa.whl", reason: "unparsable" },
                    { entry: "MOFA2", reason: "absent" },
                ],
            },
            CREATED_AT,
        );

        const caveats = presentAt(plan.steps, 0).caveats ?? [];
        expect(caveats[0]).toContain("./wheels/mofa.whl");
        expect(caveats[0]).toContain("does not parse");
        expect(caveats[0]).toContain("MOFA2");
        expect(caveats[0]).toContain("the pool does not hold it");
        // The step carries a package, thus the no-packages caveat does not apply.
        expect(caveats).toHaveLength(1);
    });

    it("says that a step with no packages was linked nothing", () => {
        const plan = buildAdHocPlan({ request: "Compare the clusters", title: "Cluster comparison" }, route, CREATED_AT);

        expect(presentAt(plan.steps, 0).packages).toEqual([]);
        expect(presentAt(plan.steps, 0).caveats).toEqual([expect.stringContaining("declares no packages")]);
    });
});

describe("createExecuteAnalysisTool — the pre-launch link pass", () => {
    const planWithPackages = {
        analytical_narrative: "test plan",
        steps: [
            { ...makeStep("step-a"), packages: ["scanpy", "numpy==1.26.4"] },
            { ...makeStep("step-b", ["step-a"]), packages: ["scanpy"] },
        ],
        created_at: "2026-01-01T00:00:00Z",
    };

    /** Drives a plan-mode execute through a tool whose injected farm links every query, and returns the queries of each farm call. */
    async function linkedFarmQueries(plan: typeof planWithPackages): Promise<Array<{ queries: Array<{ spelling: string; track?: string }> }>> {
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan }],
        });
        const { authorizer } = recordingAuthorizer();
        const { launcher } = fakeLauncher(pool);
        const farmCalls: Array<{ queries: Array<{ spelling: string; track?: string }> }> = [];
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: authorizer,
            extendAnalysisFarm: (_analysisId, queries) => {
                farmCalls.push({ queries: [...queries] });
                return okAsync(queries.map((q) => ({ kind: "linked" as const, spelling: q.spelling, version: "1.0.0" })));
            },
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("unused"));
            },
        });

        (await tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext()))._unsafeUnwrap();

        return farmCalls;
    }

    it("links the union of the step packages before the launch, and the launch proceeds", async () => {
        setEnv();
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: planWithPackages }],
        });
        const { authorizer } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        const seamCalls: Array<{ analysisId: string; queries: unknown[] }> = [];
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: authorizer,
            extendAnalysisFarm: (analysisId, queries) => {
                seamCalls.push({ analysisId, queries: [...queries] });
                return okAsync(queries.map((q) => ({ kind: "linked" as const, spelling: q.spelling, version: q.version ?? "1.0.0" })));
            },
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("the tool launches via the seam, never calls directly"));
            },
        });

        const result = (await tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext()))._unsafeUnwrap();

        // One call, with the union: "scanpy" appears in two steps and links once.
        expect(seamCalls).toHaveLength(1);
        expect(presentAt(seamCalls, 0).analysisId).toBe(ANALYSIS_ID);
        expect(presentAt(seamCalls, 0).queries).toEqual([{ spelling: "scanpy" }, { spelling: "numpy", version: "1.26.4" }]);
        expect(launches).toHaveLength(1);
        expect(result.status).toBe("in_progress");
    });

    it("a pool miss refuses the launch with the missing names, and no run reserves", async () => {
        setEnv();
        const { pool, queries } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: planWithPackages }],
        });
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: throwingAuthorizer,
            extendAnalysisFarm: (_analysisId, queries) =>
                okAsync(
                    queries.map((q) =>
                        q.spelling === "scanpy"
                            ? { kind: "absent" as const, spelling: q.spelling, acquisitionPossible: true }
                            : { kind: "linked" as const, spelling: q.spelling, version: "1.0.0" },
                    ),
                ),
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("should not be called"));
            },
        });

        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toThrow(PlanPackagesMissingError);
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-2"))).rejects.toThrow("scanpy");
        // The message names no remedy command — the remedy belongs to the embedder.
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-3"))).rejects.not.toThrow("inflexa");
        expect(launches).toHaveLength(0);
        expect(queries.some((q) => q.text.includes("INSERT INTO cortex_runs"))).toBe(false);
    });

    it("an unavailable link pass refuses with the one store reason, never as per-package absence", async () => {
        setEnv();
        const { pool, queries } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: planWithPackages }],
        });
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: throwingAuthorizer,
            // The realization reports a store it cannot read the same way for
            // every request; the refusal must carry the reason once and must
            // not name any package as missing.
            extendAnalysisFarm: (_analysisId, queries) =>
                okAsync(
                    queries.map((q) => ({
                        kind: "unavailable" as const,
                        spelling: q.spelling,
                        reason: "the dependency graph names 1 edge(s) that it does not hold",
                    })),
                ),
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("should not be called"));
            },
        });

        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toThrow("the store cannot answer");
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-2"))).rejects.toThrow("dependency graph names 1 edge");
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-3"))).rejects.not.toThrow("does not hold: scanpy");
        expect(launches).toHaveLength(0);
        expect(queries.some((q) => q.text.includes("INSERT INTO cortex_runs"))).toBe(false);
    });

    it("two spellings of one fold send two requests, each with its own spelling", async () => {
        setEnv();
        const spelledPlan = {
            ...planWithPackages,
            steps: [
                { ...makeStep("step-a"), packages: ["Seurat"] },
                { ...makeStep("step-b", ["step-a"]), packages: ["seurat"] },
            ],
        };
        const farmCalls = await linkedFarmQueries(spelledPlan);

        // Two spellings are two identities, thus the union keeps both and the
        // pool answers each one. An outcome echoes the requested spelling, and
        // a fold would send a remedy after a package that no repository holds.
        expect(farmCalls).toHaveLength(1);
        expect(presentAt(farmCalls, 0).queries).toEqual([{ spelling: "Seurat" }, { spelling: "seurat" }]);
    });

    it("a prefixed entry reaches the seam with its track", async () => {
        setEnv();
        const prefixedPlan = {
            ...planWithPackages,
            steps: [
                { ...makeStep("step-a"), packages: ["python:igraph", "r:decoupleR"] },
                { ...makeStep("step-b", ["step-a"]), packages: ["r:igraph", "scanpy"] },
            ],
        };
        const farmCalls = await linkedFarmQueries(prefixedPlan);

        // Two prefixes of one spelling make TWO queries: the plan names two
        // packages. The union dedupes equal queries, in first-occurrence order.
        expect(farmCalls).toHaveLength(1);
        expect(presentAt(farmCalls, 0).queries).toEqual([
            { spelling: "igraph", track: "python" },
            { spelling: "decoupleR", track: "r" },
            { spelling: "igraph", track: "r" },
            { spelling: "scanpy" },
        ]);
    });

    it("two spellings of one fold reach the seam as two bare requests", async () => {
        setEnv();
        // `decoupler` is a Python distribution and `decoupleR` is an R package.
        // A fold of the two would drop one, and the R package would never link.
        const twoIdentityPlan = {
            ...planWithPackages,
            steps: [
                { ...makeStep("step-a"), packages: ["decoupler"] },
                { ...makeStep("step-b", ["step-a"]), packages: ["decoupleR"] },
            ],
        };
        const farmCalls = await linkedFarmQueries(twoIdentityPlan);

        expect(farmCalls).toHaveLength(1);
        expect(presentAt(farmCalls, 0).queries).toEqual([{ spelling: "decoupler" }, { spelling: "decoupleR" }]);
    });

    it("equal queries make one request", async () => {
        setEnv();
        const repeatedPlan = {
            ...planWithPackages,
            steps: [
                { ...makeStep("step-a"), packages: ["scanpy"] },
                { ...makeStep("step-b", ["step-a"]), packages: ["scanpy"] },
            ],
        };
        const farmCalls = await linkedFarmQueries(repeatedPlan);

        expect(farmCalls).toHaveLength(1);
        expect(presentAt(farmCalls, 0).queries).toEqual([{ spelling: "scanpy" }]);
    });

    it("a bare entry beside a qualified entry keeps its own refusal", async () => {
        setEnv();
        // The union absorbs nothing: the bare entry is its own ask, and the
        // pool answers it as a collision. An absorption would drop that
        // refusal, and a wrong track would then link in silence.
        const mixedPlan = {
            ...planWithPackages,
            steps: [
                { ...makeStep("step-a"), packages: ["python:igraph"] },
                { ...makeStep("step-b", ["step-a"]), packages: ["igraph"] },
            ],
        };
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: mixedPlan }],
        });
        const { launcher, launches } = fakeLauncher(pool);
        const seamCalls: Array<{ queries: Array<{ spelling: string; track?: string }> }> = [];
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: throwingAuthorizer,
            extendAnalysisFarm: (_analysisId, queries) => {
                seamCalls.push({ queries: [...queries] });
                return okAsync(
                    queries.map((q) =>
                        q.track === undefined
                            ? {
                                  kind: "collision" as const,
                                  spelling: q.spelling,
                                  storeDirs: ["igraph-0.11.9-aaaaaaaa", "igraph-2.1.4-bbbbbbbb"] as const,
                              }
                            : { kind: "linked" as const, spelling: q.spelling, version: "1.0.0" },
                    ),
                );
            },
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("should not be called"));
            },
        });

        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toThrow("python:igraph");
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-2"))).rejects.toThrow("r:igraph");
        expect(presentAt(seamCalls, 0).queries).toEqual([{ spelling: "igraph", track: "python" }, { spelling: "igraph" }]);
        expect(launches).toHaveLength(0);
    });

    it("a collision refusal names the two store directories and the two prefixed forms", async () => {
        setEnv();
        const bareBothTrackPlan = {
            ...planWithPackages,
            steps: [{ ...makeStep("step-a"), packages: ["igraph"] }],
        };
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: bareBothTrackPlan }],
        });
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: throwingAuthorizer,
            extendAnalysisFarm: (_analysisId, queries) =>
                okAsync(
                    queries.map((q) => ({
                        kind: "collision" as const,
                        spelling: q.spelling,
                        storeDirs: ["igraph-0.11.9-aaaaaaaa", "igraph-2.1.4-bbbbbbbb"] as const,
                        detail: "python igraph-0.11.9-aaaaaaaa, r igraph-2.1.4-bbbbbbbb",
                    })),
                ),
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("should not be called"));
            },
        });

        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toThrow("igraph-0.11.9-aaaaaaaa");
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-2"))).rejects.toThrow("igraph-2.1.4-bbbbbbbb");
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-3"))).rejects.toThrow("python:igraph");
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-4"))).rejects.toThrow("r:igraph");
        expect(launches).toHaveLength(0);
    });

    it.each<[string, ExtendAnalysisFarm]>([
        ["an err", () => errAsync({ reason: "the graph file is locked by another process", suspend: false })],
        ["a rejection", () => new ResultAsync(Promise.reject(new Error("the graph file is locked by another process")))],
    ])("%s of the realization refuses the launch as the one store reason, not as a raw error", async (_label, extendAnalysisFarm) => {
        setEnv();
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: planWithPackages }],
        });
        const { launcher, launches } = fakeLauncher(pool);
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: throwingAuthorizer,
            extendAnalysisFarm,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("should not be called"));
            },
        });

        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext())).rejects.toThrow(PlanPackagesMissingError);
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-2"))).rejects.toThrow("the store cannot answer");
        await expect(tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-3"))).rejects.toThrow("locked by another process");
        expect(launches).toHaveLength(0);
    });

    it("a plan with no packages calls the seam not at all", async () => {
        setEnv();
        const { pool } = fakePool({
            "SELECT p.plan FROM cortex_plans": [{ plan: validPlan }],
        });
        const { authorizer } = recordingAuthorizer();
        const { launcher, launches } = fakeLauncher(pool);
        let seamCalled = false;
        const tool = executeAnalysisTool({
            pool,
            runLauncher: launcher,
            runAuthorizer: authorizer,
            extendAnalysisFarm: () => {
                seamCalled = true;
                return okAsync([]);
            },
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("unused"));
            },
        });

        (await tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext()))._unsafeUnwrap();

        expect(seamCalled).toBe(false);
        expect(launches).toHaveLength(1);
    });
});

/**
 * A pool whose statements pass through `intercept` first, on the pool and on the client of a
 * transaction. `intercept` gives an error to fail the statement, or nothing to let it run. The launch
 * reads the pool through `query` and `connect` only, thus a bare object stands for it.
 */
function interceptingPool(pool: Pool, intercept: (text: string) => Error | undefined | Promise<Error | undefined>): Querier & Connectable {
    const guarded =
        (query: Querier["query"]) =>
        // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- R mirrors the caller-bound Querier.query shape this double wraps; callers bind the row type.
        async <R extends QueryResultRow>(textOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }> => {
            const error = await intercept(typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text);
            if (error) throw error;
            return query(textOrConfig, values);
        };
    return {
        query: (textOrConfig, values) => guarded(pool.query.bind(pool))(textOrConfig, values),
        connect: async () => {
            const client = await pool.connect();
            return {
                query: (textOrConfig, values) => guarded(client.query.bind(client))(textOrConfig, values),
                release: () => client.release(),
            };
        },
    };
}

/** A pool that fails the statements the matcher names, also inside a transaction, and delegates the others. */
function poolFailingOn(pool: Pool, failure: (text: string) => Error | undefined): Querier & Connectable {
    return interceptingPool(pool, failure);
}

/** The dedup collision as the driver reports it: the unique violation of the active-plan index. */
function activePlanViolation(): Error {
    return Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505", constraint: "idx_cortex_runs_active_plan" });
}

describe("the launch of a stored plan, over a real database", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeEach(async () => {
        const rig = await setupDbosForTests("launch_stored_plan");
        pool = rig.pool;
        drop = () => rig.drop();
        (await upsertAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        (await upsertAnalysis(pool, "analysis-other"))._unsafeUnwrap();
        (await createThreadStore(pool).createThread({ threadId: "thread-1", analysisId: ANALYSIS_ID, userId: "user-1" }))._unsafeUnwrap();
    });

    afterEach(async () => {
        await drop();
    });

    const planWithPackages = { ...validPlan, steps: [{ ...makeStep("step-a"), packages: ["scanpy"] }] };

    async function seedPlan(plan: unknown, planId = PLAN_ID, analysisId = ANALYSIS_ID): Promise<void> {
        (await upsertPlan(pool, { planId, analysisId, plan }))._unsafeUnwrap();
    }

    async function runRows(): Promise<Array<{ run_id: string; plan_id: string | null; thread_id: string | null; status: string; error: string | null }>> {
        const { rows } = await pool.query<{
            run_id: string;
            plan_id: string | null;
            thread_id: string | null;
            status: string;
            error: string | null;
        }>("SELECT run_id, plan_id, thread_id, status, error FROM cortex_runs ORDER BY started_at, run_id");
        return rows;
    }

    async function subscriptionRows(): Promise<Array<{ run_id: string; thread_id: string; mode: string }>> {
        const { rows } = await pool.query<{ run_id: string; thread_id: string; mode: string }>(
            "SELECT run_id, thread_id, mode FROM cortex_run_subscriptions ORDER BY run_id, thread_id",
        );
        return rows;
    }

    function deps(over: Partial<LaunchPlanRunDeps> = {}): LaunchPlanRunDeps {
        return {
            pool,
            executeAnalysisWorkflow: () => {
                return Promise.reject(new Error("the launcher starts the workflow"));
            },
            runAuthorizer: recordingAuthorizer().authorizer,
            runLauncher: fakeLauncher(pool).launcher,
            services: SERVICES,
            runModels: TEST_RUN_MODELS,
            endDeadRun: noDeadRun,
            ...over,
        };
    }

    const session = () => fakeContext().session;

    it("an ad hoc run stores its plan with its chat, and its row with no approval", async () => {
        const tool = executeAnalysisTool(deps());

        const run = (await tool.execute({ mode: "adhoc", title: AD_HOC_TITLE, request: "Compare the clusters" }, fakeContext("call-adhoc-db")))._unsafeUnwrap();

        const { rows } = await pool.query(
            "SELECT p.thread_id AS plan_thread, r.thread_id AS run_thread, r.approved_at FROM cortex_runs r JOIN cortex_plans p USING (plan_id) WHERE r.run_id = $1",
            [run.runId],
        );
        expect(rows).toEqual([{ plan_thread: "thread-1", run_thread: "thread-1", approved_at: null }]);
    });

    describe("launchPlanRun", () => {
        it("starts the run of a valid plan and records the plan id and the thread id on the run row", async () => {
            await seedPlan(validPlan);
            const { launcher, launches } = fakeLauncher(pool);

            const launch = (await launchPlanRun(deps({ runLauncher: launcher }), { session: session(), planId: PLAN_ID }))._unsafeUnwrap();

            expect(launch.started).toBe(true);
            expect(launches.map(({ workflowId }) => workflowId)).toEqual([launch.runId]);
            expect(await runRows()).toEqual([{ run_id: launch.runId, plan_id: PLAN_ID, thread_id: "thread-1", status: "running", error: null }]);
            expect(await subscriptionRows()).toEqual([{ run_id: launch.runId, thread_id: "thread-1", mode: "wake" }]);
        });

        it("makes the run agent thread with the run, and a launch with no thread subscribes nobody", async () => {
            await seedPlan(validPlan);
            const plansPage: RequestSession = { ...session(), scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" } };

            const launch = (await launchPlanRun(deps(), { session: plansPage, planId: PLAN_ID }))._unsafeUnwrap();

            const agent = (await runAgentOfRun(pool, launch.runId))._unsafeUnwrap();
            expect(agent).toMatchObject({
                threadId: runAgentThreadIdOf(launch.runId),
                handle: runAgentHandleOf(launch.runId),
                kind: "run",
                parentThreadId: null,
            });
            expect(await subscriptionRows()).toEqual([]);
        });

        it("records the user of the launching session on the run row of a plan", async () => {
            await seedPlan(validPlan);

            const launch = (await launchPlanRun(deps(), { session: session(), planId: PLAN_ID }))._unsafeUnwrap();

            const { rows } = await pool.query<{ user_id: string | null }>("SELECT user_id FROM cortex_runs WHERE run_id = $1", [launch.runId]);
            expect(rows[0]?.user_id).toBe("user-1");
        });

        it("gives the run of a given id again, and authorizes and launches nothing", async () => {
            await seedPlan(validPlan);
            const { launcher, launches } = fakeLauncher(pool);

            const first = (await launchPlanRun(deps({ runLauncher: launcher }), { session: session(), planId: PLAN_ID, runId: "r-call" }))._unsafeUnwrap();
            const again = (
                await launchPlanRun(deps({ runLauncher: launcher, runAuthorizer: throwingAuthorizer }), {
                    session: session(),
                    planId: PLAN_ID,
                    runId: "r-call",
                })
            )._unsafeUnwrap();

            expect(first).toEqual({ runId: "r-call", started: true });
            expect(again).toEqual({ runId: "r-call", started: true });
            expect(launches.map((launch) => launch.workflowId)).toEqual(["r-call"]);
            expect((await runRows()).map((row) => row.run_id)).toEqual(["r-call"]);
        });

        it("keeps the run of a given id after it ended, also when a later run holds the slot", async () => {
            await seedPlan(validPlan);
            (
                await insertRun(pool, {
                    runId: "r-call",
                    analysisId: ANALYSIS_ID,
                    threadId: "thread-1",
                    workflowName: "executeAnalysis",
                    planId: PLAN_ID,
                    userId: session().identity.user,
                })
            )._unsafeUnwrap();
            (await updateRunStatus(pool, "r-call", "completed"))._unsafeUnwrap();
            (
                await insertRun(pool, { runId: "r-later", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID })
            )._unsafeUnwrap();
            const { launcher, launches } = fakeLauncher(pool);

            const launch = (await launchPlanRun(deps({ runLauncher: launcher }), { session: session(), planId: PLAN_ID, runId: "r-call" }))._unsafeUnwrap();

            // A rerun of the call gives the run that ended, and it authorizes and launches nothing.
            expect(launch).toMatchObject({ runId: "r-call", started: true });
            expect(launches).toEqual([]);
            expect((await runRows()).map((row) => row.run_id).sort()).toEqual(["r-call", "r-later"]);
        });

        it("gives the active run with started false, and links, reserves, and authorizes nothing", async () => {
            await seedPlan(planWithPackages);
            (
                await insertRun(pool, { runId: "r-active", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID })
            )._unsafeUnwrap();
            let linked = false;
            const { launcher, launches } = fakeLauncher(pool);

            const launch = (
                await launchPlanRun(
                    deps({
                        runLauncher: launcher,
                        runAuthorizer: throwingAuthorizer,
                        extendAnalysisFarm: () => {
                            linked = true;
                            return okAsync([]);
                        },
                    }),
                    { session: session(), planId: PLAN_ID },
                )
            )._unsafeUnwrap();

            expect(launch).toEqual({ runId: "r-active", started: false });
            expect(linked).toBe(false);
            expect(launches).toHaveLength(0);
            expect((await runRows()).map((row) => row.run_id)).toEqual(["r-active"]);
            // The thread that launched the plan again follows the run that it got.
            expect(await subscriptionRows()).toEqual([{ run_id: "r-active", thread_id: "thread-1", mode: "wake" }]);
        });

        it("refuses an unknown plan and a plan of another analysis with plan_not_found, and reserves no run", async () => {
            await seedPlan(validPlan, "pln-0000000a", "analysis-other");

            const unknown = (await launchPlanRun(deps(), { session: session(), planId: PLAN_ID }))._unsafeUnwrapErr();
            const foreign = (await launchPlanRun(deps(), { session: session(), planId: "pln-0000000a" }))._unsafeUnwrapErr();

            expect(unknown).toEqual({ type: "plan_not_found", planId: PLAN_ID });
            expect(foreign).toEqual({ type: "plan_not_found", planId: "pln-0000000a" });
            expect(await runRows()).toEqual([]);
        });

        it("refuses a step whose agent is not an enabled executor with agent_unavailable, names each such step, and reserves no run", async () => {
            await seedPlan({
                ...validPlan,
                steps: [makeStep("step-a"), { ...makeStep("step-b"), agent: "bulk-transcriptomics-agent" }, { ...makeStep("step-c"), agent: "drug-analyst" }],
            });

            const refusal = (
                await launchPlanRun(deps({ services: testCatalogServices(CUSTOM_CATALOG), runAuthorizer: throwingAuthorizer }), {
                    session: session(),
                    planId: PLAN_ID,
                })
            )._unsafeUnwrapErr();

            expect(refusal).toEqual({
                type: "agent_unavailable",
                planId: PLAN_ID,
                steps: [
                    { stepId: "step-b", agentId: "bulk-transcriptomics-agent" },
                    { stepId: "step-c", agentId: "drug-analyst" },
                ],
            });
            expect(await runRows()).toEqual([]);
        });

        it("refuses a template that the person cannot use with template_not_shared, names the template and its owner, and reserves no run", async () => {
            await seedPlan({ ...validPlan, steps: [{ ...makeStep("step-a"), kind: "template", template: "custom/my-de@1" }] });

            const refusal = (
                await launchPlanRun(deps({ services: testCatalogServices(UNSHARED_TEMPLATE_CATALOG), runAuthorizer: throwingAuthorizer }), {
                    session: session(),
                    planId: PLAN_ID,
                })
            )._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "template_not_shared", name: "my-de", owner: "Ada Lovelace" });
            expect(await runRows()).toEqual([]);
        });

        it("gives the run authorizer the version ids that the snapshot of the run pins", async () => {
            await seedPlan({ ...validPlan, steps: [{ ...makeStep("step-a"), kind: "template", template: "custom/my-de@1" }] });
            const { authorizer, inputs } = recordingAuthorizer();

            (
                await launchPlanRun(deps({ services: testCatalogServices(VERSIONED_TEMPLATE_CATALOG), runAuthorizer: authorizer }), {
                    session: session(),
                    planId: PLAN_ID,
                })
            )._unsafeUnwrap();

            expect(inputs.map((input) => input.pinnedVersionIds)).toEqual([["tv-1"]]);
        });

        it("runs a step on the custom executor that the plan names, and the run keeps the identity of that agent", async () => {
            await seedPlan({ ...validPlan, steps: [{ ...makeStep("step-a"), agent: "flow-cytometry" }] });
            const { launcher, launches } = fakeLauncher(pool);

            (
                await launchPlanRun(deps({ services: testCatalogServices(CUSTOM_CATALOG), runLauncher: launcher }), {
                    session: session(),
                    planId: PLAN_ID,
                })
            )._unsafeUnwrap();

            expect(launchedInput(launches[0]?.input).agentByStepId).toEqual({ "step-a": "flow-cytometry" });
            // The run keeps the setup of its launch: the agent of the step with its attachments and its model, and the run agent.
            const { setup } = z.object({ setup: RunSetupSnapshotSchema }).parse(launches[0]?.input);
            expect(Object.keys(setup.agents)).toEqual(["flow-cytometry"]);
            expect(setup.agents["flow-cytometry"]?.identity).toMatchObject({
                id: "flow-cytometry",
                role: "executor",
                prompt: "You analyze flow cytometry data.",
            });
            expect(setup.agents["flow-cytometry"]?.model).toBe(TEST_RUN_MODELS.executor);
            expect(setup.runAgent.identity.role).toBe("run");
        });

        it("refuses a plan that fails the schema as malformed, and a plan that fails the validation with its errors", async () => {
            await seedPlan({ steps: "not a list" });
            await seedPlan({ ...validPlan, steps: [makeStep("a", ["b"]), makeStep("b", ["a"])] }, "pln-0000000b");

            const malformed = (await launchPlanRun(deps(), { session: session(), planId: PLAN_ID }))._unsafeUnwrapErr();
            const invalid = (await launchPlanRun(deps(), { session: session(), planId: "pln-0000000b" }))._unsafeUnwrapErr();

            expect(malformed).toEqual({ type: "plan_invalid", planId: PLAN_ID, malformed: true, errors: [] });
            expect(invalid).toMatchObject({ type: "plan_invalid", planId: "pln-0000000b", malformed: false });
            if (!("errors" in invalid)) throw new Error("plan_invalid carries the step errors");
            expect(invalid.errors.length).toBeGreaterThan(0);
            expect(await runRows()).toEqual([]);
        });

        it("refuses a package miss with the missing entry and leaves no run row", async () => {
            await seedPlan(planWithPackages);

            const refusal = (
                await launchPlanRun(
                    deps({
                        runAuthorizer: throwingAuthorizer,
                        extendAnalysisFarm: (_analysisId, queries) =>
                            okAsync(queries.map((q) => ({ kind: "absent" as const, spelling: q.spelling, acquisitionPossible: true }))),
                    }),
                    { session: session(), planId: PLAN_ID },
                )
            )._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "packages_missing", missing: ["scanpy"], collisions: [] });
            expect(await runRows()).toEqual([]);
        });

        it("refuses an unavailable link pass with the reason of the store", async () => {
            await seedPlan(planWithPackages);

            const refusal = (
                await launchPlanRun(
                    deps({
                        runAuthorizer: throwingAuthorizer,
                        extendAnalysisFarm: (_analysisId, queries) =>
                            okAsync(queries.map((q) => ({ kind: "unavailable" as const, spelling: q.spelling, reason: "the farm is locked" }))),
                    }),
                    { session: session(), planId: PLAN_ID },
                )
            )._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "packages_missing", missing: [], collisions: [], unavailable: "the farm is locked" });
        });

        it("leaves no run when the authorization is refused, and gives not_authorized with the reason", async () => {
            await seedPlan(validPlan);
            const refusing: RunAuthorizer = { ...throwingAuthorizer, authorize: () => errAsync({ reason: "mint refused", suspend: false }) };

            const refusal = (await launchPlanRun(deps({ runAuthorizer: refusing }), { session: session(), planId: PLAN_ID }))._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "not_authorized", kind: "failed", transient: false, reason: "mint refused" });
            expect(await runRows()).toEqual([]);
        });

        it("keeps the transient flag of a failure of the authorization", async () => {
            await seedPlan(validPlan);
            const unavailable: RunAuthorizer = {
                ...throwingAuthorizer,
                authorize: () => errAsync({ reason: "identity_unavailable", suspend: false, transient: true }),
            };

            const refusal = (await launchPlanRun(deps({ runAuthorizer: unavailable }), { session: session(), planId: PLAN_ID }))._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "not_authorized", kind: "failed", transient: true, reason: "identity_unavailable" });
            expect(await runRows()).toEqual([]);
        });

        it("keeps the kind of a refused credential", async () => {
            await seedPlan(validPlan);
            const expired: RunAuthorizer = {
                ...throwingAuthorizer,
                authorize: () => errAsync({ reason: "credential_expired", suspend: false, credential: true }),
            };

            const refusal = (await launchPlanRun(deps({ runAuthorizer: expired }), { session: session(), planId: PLAN_ID }))._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "not_authorized", kind: "credential", reason: "credential_expired" });
            expect(await runRows()).toEqual([]);
        });

        it("leaves no run when the host refuses with the suspend flag, gives suspended with the reason, and leaves the analysis as it was", async () => {
            await seedPlan(validPlan);
            const suspending: RunAuthorizer = { ...throwingAuthorizer, authorize: () => errAsync({ reason: "no_funds", suspend: true }) };
            const before = await pool.query("SELECT status, updated_at FROM cortex_analysis_state WHERE analysis_id = $1", [ANALYSIS_ID]);

            const refusal = (await launchPlanRun(deps({ runAuthorizer: suspending }), { session: session(), planId: PLAN_ID }))._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "suspended", reason: "no_funds" });
            expect(await runRows()).toEqual([]);
            const after = await pool.query("SELECT status, updated_at FROM cortex_analysis_state WHERE analysis_id = $1", [ANALYSIS_ID]);
            expect(before.rows).toMatchObject([{ status: "active" }]);
            expect(after.rows).toEqual(before.rows);
        });

        it("gives the run of a concurrent launch with started false when its run holds the slot, and revokes its own authorization", async () => {
            await seedPlan(planWithPackages);
            const { launcher, launches } = fakeLauncher(pool);
            const { authorizer, revokes } = recordingAuthorizer();
            // The farm link function runs after the active-run read and before the transaction, which is the window of a concurrent launch.
            const racing: LaunchPlanRunDeps["extendAnalysisFarm"] = (_analysisId, queries) =>
                ResultAsync.fromSafePromise(
                    insertRun(pool, { runId: "r-concurrent", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID }).match(
                        () => {},
                        () => {},
                    ),
                ).map(() => queries.map((q) => ({ kind: "linked" as const, spelling: q.spelling, version: "1.0.0" })));

            const launch = (
                await launchPlanRun(deps({ runLauncher: launcher, runAuthorizer: authorizer, extendAnalysisFarm: racing }), {
                    session: session(),
                    planId: PLAN_ID,
                })
            )._unsafeUnwrap();

            expect(launch).toEqual({ runId: "r-concurrent", started: false });
            expect(launches).toHaveLength(0);
            expect((await runRows()).map((row) => row.run_id)).toEqual(["r-concurrent"]);
            expect(revokes).toEqual(["run-not-started"]);
        });

        it("gives store_failed with the collision when no run holds the slot after it", async () => {
            await seedPlan(validPlan);
            const colliding = poolFailingOn(pool, (text) => (text.includes("INSERT INTO cortex_runs") ? activePlanViolation() : undefined));

            const refusal = (
                await launchPlanRun(deps({ pool: colliding, runLauncher: fakeLauncher(colliding).launcher }), { session: session(), planId: PLAN_ID })
            )._unsafeUnwrapErr();

            expect(refusal).toMatchObject({ type: "store_failed", cause: { type: "constraint_violation", constraint: "idx_cortex_runs_active_plan" } });
        });

        it("gives store_failed when a read of the store fails, and does not reject", async () => {
            await seedPlan(validPlan);
            const flaky = poolFailingOn(pool, (text) => (text.includes("SELECT p.plan FROM cortex_plans") ? new Error("read boom") : undefined));

            const refusal = (await launchPlanRun(deps({ pool: flaky }), { session: session(), planId: PLAN_ID }))._unsafeUnwrapErr();

            expect(refusal).toMatchObject({ type: "store_failed", cause: { type: "query_failed", op: "plans.loadPlan" } });
        });

        it("revokes the authorization, leaves no run, and gives launch_failed with the cause when the start fails", async () => {
            await seedPlan(validPlan);
            const { authorizer, revokes } = recordingAuthorizer();

            const refusal = (
                await launchPlanRun(deps({ runAuthorizer: authorizer, runLauncher: fakeLauncher(pool, { failsToStart: true }).launcher }), {
                    session: session(),
                    planId: PLAN_ID,
                })
            )._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "launch_failed", cause: START_REFUSED });
            expect(revokes).toEqual(["run-not-started"]);
            expect(await runRows()).toEqual([]);
        });

        it("gives the run and keeps its authorization when the answer of the commit is lost", async () => {
            await seedPlan(validPlan);
            const { authorizer, revokes } = recordingAuthorizer();

            const launch = (
                await launchPlanRun(deps({ runAuthorizer: authorizer, runLauncher: fakeLauncher(pool, { losesTheAnswer: true }).launcher }), {
                    session: session(),
                    planId: PLAN_ID,
                    runId: "r-call",
                })
            )._unsafeUnwrap();

            expect(launch).toEqual({ runId: "r-call", started: true });
            expect(revokes).toEqual([]);
            expect((await queryRun(pool, "r-call"))._unsafeUnwrap()).toMatchObject({ status: "running", mandateId: "mandate-1" });
        });

        it("keeps the authorization of a run whose commit lands after its answer is lost", async () => {
            await seedPlan(validPlan);
            const { authorizer, revokes } = recordingAuthorizer();
            const late: RunLauncher = {
                launchWith: (_workflow, _opts, write) =>
                    new ResultAsync(
                        (async () => {
                            const client = await pool.connect();
                            await client.query("BEGIN");
                            const written = await write(client);
                            void sleep(300).then(async () => {
                                await client.query("COMMIT");
                                client.release();
                            });
                            return written.andThen(() => err(COMMIT_UNANSWERED));
                        })(),
                    ),
            };

            const launch = await launchPlanRun(deps({ runAuthorizer: authorizer, runLauncher: late }), {
                session: session(),
                planId: PLAN_ID,
                runId: "r-late",
            });

            expect(launch._unsafeUnwrap()).toEqual({ runId: "r-late", started: true });
            expect(revokes).toEqual([]);
        });

        it("revokes the authorization of a start that rolled back, also when the store does not answer after it", async () => {
            await seedPlan(validPlan);
            const { authorizer, revokes } = recordingAuthorizer();
            let failed = false;
            const down = poolFailingOn(pool, () => (failed ? new Error("the store is down") : undefined));
            const failing: RunLauncher = {
                launchWith: () => {
                    failed = true;
                    return errAsync(START_REFUSED);
                },
            };

            const refusal = await launchPlanRun(deps({ pool: down, runAuthorizer: authorizer, runLauncher: failing }), { session: session(), planId: PLAN_ID });

            expect(refusal._unsafeUnwrapErr().type).toBe("store_failed");
            expect(revokes).toEqual(["run-not-started"]);
        });

        it("refuses the id of a run of a different launch that commits between the reads of this launch", async () => {
            await seedPlan(validPlan);
            const racing = interceptingPool(pool, async (text) => {
                if (text.includes("FROM cortex_runs") && text.includes("status = 'running'")) {
                    const other = { runId: "r-call", analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId: PLAN_ID, userId: "user-2" };
                    (await insertRun(pool, other))._unsafeUnwrap();
                }
                return undefined;
            });

            const refusal = await launchPlanRun(deps({ pool: racing }), { session: session(), planId: PLAN_ID, runId: "r-call" });

            expect(refusal._unsafeUnwrapErr()).toEqual({ type: "run_not_found", runId: "r-call" });
        });

        it("starts nothing for a stale view when a rival run starts and ends during the launch", async () => {
            await seedPlan(validPlan);
            const rival = await pool.connect();
            try {
                await rival.query("BEGIN");
                (await lockForLaunch(rival, { analysisId: ANALYSIS_ID, planId: PLAN_ID }))._unsafeUnwrap();
                (await insertRun(rival, { runId: "r-rival", analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId: PLAN_ID }))._unsafeUnwrap();
                (await updateRunStatus(rival, "r-rival", "completed"))._unsafeUnwrap();
                const { launcher, launches } = fakeLauncher(pool);
                const launch = launchPlanRun(deps({ runLauncher: launcher }), { session: session(), planId: PLAN_ID, newestRunId: null });
                await untilALockWaits(pool);
                await rival.query("COMMIT");

                expect((await launch)._unsafeUnwrap()).toEqual({ runId: "r-rival", started: false });
                expect(launches).toEqual([]);
            } finally {
                rival.release();
            }
        });

        /** A purge that holds only the row of the analysis until the launch waits for it, and then deletes and commits. */
        async function besidePurge<T>(launch: () => Promise<T>): Promise<T> {
            const purge = await pool.connect();
            try {
                await purge.query("BEGIN");
                await purge.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1 FOR NO KEY UPDATE", [ANALYSIS_ID]);
                const launched = launch();
                await untilALockWaits(pool);
                await purge.query("DELETE FROM cortex_run_subscriptions");
                for (const table of ["cortex_runs", "cortex_plans", "cortex_analysis_threads", "cortex_analysis_state"]) {
                    await purge.query(`DELETE FROM ${table} WHERE analysis_id = $1`, [ANALYSIS_ID]);
                }
                await purge.query("COMMIT");
                return await launched;
            } finally {
                purge.release(true);
            }
        }

        it("subscribes no thread to an active run that a purge deletes during the launch", async () => {
            await seedPlan(validPlan);
            (await insertRun(pool, { runId: "r-active", analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId: PLAN_ID }))._unsafeUnwrap();

            const launch = await besidePurge(async () => launchPlanRun(deps(), { session: session(), planId: PLAN_ID }));

            expect(launch._unsafeUnwrap()).toEqual({ runId: "r-active", started: false });
            expect((await pool.query("SELECT 1 FROM cortex_run_subscriptions")).rowCount).toBe(0);
        });

        it("fails a launch that waited for a purge, revokes its authorization, and leaves no row", async () => {
            await seedPlan(validPlan);
            const { authorizer, revokes, inputs } = recordingAuthorizer();
            const { launcher, launches } = fakeLauncher(pool);

            const launch = await besidePurge(async () =>
                launchPlanRun(deps({ runAuthorizer: authorizer, runLauncher: launcher }), { session: session(), planId: PLAN_ID }),
            );

            expect(launch._unsafeUnwrapErr()).toEqual({ type: "plan_not_found", planId: PLAN_ID });
            expect(inputs).toHaveLength(1);
            expect(revokes).toHaveLength(1);
            expect(launches).toEqual([]);
            for (const table of ["cortex_runs", "cortex_run_subscriptions", "cortex_plans"])
                expect((await pool.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
            expect((await pool.query("SELECT 1 FROM cortex_analysis_threads WHERE thread_type = 'run'")).rowCount).toBe(0);
        });

        it("fails a retry that waited for a purge for its deleted thread, and revokes its authorization", async () => {
            await seedPlan(validPlan);
            (await insertRun(pool, { runId: "r-source", analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId: PLAN_ID }))._unsafeUnwrap();
            (await updateRunStatus(pool, "r-source", "failed"))._unsafeUnwrap();
            const { authorizer, revokes } = recordingAuthorizer();
            const retry = { session: session(), planId: PLAN_ID, runId: "r-retry", retriedFromRunId: "r-source", reusedStepRunById: {} };

            const launch = await besidePurge(async () => launchRetryPlanRun(deps({ runAuthorizer: authorizer }), retry));

            expect(launch._unsafeUnwrapErr()).toEqual({ type: "thread_not_found" });
            expect(revokes).toHaveLength(1);
            expect((await pool.query("SELECT 1 FROM cortex_runs")).rowCount).toBe(0);
        });

        it("gives one run to two equal launches at the same time, and revokes the authorization that the run does not hold", async () => {
            await seedPlan(validPlan);
            const { authorizer, revokes, inputs } = recordingAuthorizer();
            const { launcher, launches } = fakeLauncher(pool);
            const call = () =>
                launchPlanRun(deps({ runAuthorizer: authorizer, runLauncher: launcher }), { session: session(), planId: PLAN_ID, runId: "r-call" });

            const outcomes = await Promise.all([1, 2].map(call));

            expect(outcomes.map((outcome) => outcome._unsafeUnwrap())).toEqual([
                { runId: "r-call", started: true },
                { runId: "r-call", started: true },
            ]);
            expect(launches).toHaveLength(1);
            expect(revokes).toHaveLength(inputs.length - 1);
        });

        it("refuses the id of a run of a different person, and tells nothing about that run", async () => {
            await seedPlan(validPlan);
            (
                await insertRun(pool, { runId: "r-other", analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId: PLAN_ID, userId: "user-2" })
            )._unsafeUnwrap();

            const refusal = (
                await launchPlanRun(deps({ runAuthorizer: throwingAuthorizer }), { session: session(), planId: PLAN_ID, runId: "r-other" })
            )._unsafeUnwrapErr();

            expect(refusal).toEqual({ type: "run_not_found", runId: "r-other" });
        });

        describe("the newest run that the caller saw", () => {
            async function endedRun(runId: string, startedAt?: string): Promise<void> {
                (
                    await insertRun(pool, {
                        runId,
                        analysisId: ANALYSIS_ID,
                        threadId: null,
                        workflowName: "executeAnalysis",
                        planId: PLAN_ID,
                        startedAt,
                    })
                )._unsafeUnwrap();
                (await updateRunStatus(pool, runId, "completed"))._unsafeUnwrap();
            }

            it("gives the newest run with started false for a stale view, and links, reserves, and authorizes nothing", async () => {
                await seedPlan(planWithPackages);
                await endedRun("r1");
                const links: unknown[] = [];
                const { launcher, launches } = fakeLauncher(pool);

                const launch = (
                    await launchPlanRun(
                        deps({
                            runLauncher: launcher,
                            runAuthorizer: throwingAuthorizer,
                            extendAnalysisFarm: (_analysisId, queries) => {
                                links.push(queries);
                                return okAsync([]);
                            },
                        }),
                        { session: session(), planId: PLAN_ID, newestRunId: null },
                    )
                )._unsafeUnwrap();

                expect(launch).toEqual({ runId: "r1", started: false });
                expect(links).toEqual([]);
                expect(launches).toHaveLength(0);
                expect((await runRows()).map((row) => row.run_id)).toEqual(["r1"]);
            });

            it("starts a run again when the view shows the newest run", async () => {
                await seedPlan(validPlan);
                await endedRun("r1");

                const launch = (await launchPlanRun(deps(), { session: session(), planId: PLAN_ID, newestRunId: "r1" }))._unsafeUnwrap();

                expect(launch.started).toBe(true);
                expect(launch.runId).not.toBe("r1");
                expect((await runRows()).map((row) => row.run_id)).toContain(launch.runId);
            });

            it("starts the first run for a view that showed no run", async () => {
                await seedPlan(validPlan);

                const launch = (await launchPlanRun(deps(), { session: session(), planId: PLAN_ID, newestRunId: null }))._unsafeUnwrap();

                expect(launch.started).toBe(true);
            });

            it("compares nothing when the caller gives no newest run", async () => {
                await seedPlan(validPlan);
                await endedRun("r1");

                const launch = (await launchPlanRun(deps(), { session: session(), planId: PLAN_ID }))._unsafeUnwrap();

                expect(launch.started).toBe(true);
                expect(launch.runId).not.toBe("r1");
            });

            it("refuses a view of a run that the plan does not have, and reserves nothing", async () => {
                await seedPlan(planWithPackages);
                let linked = false;

                const refusal = (
                    await launchPlanRun(
                        deps({
                            runAuthorizer: throwingAuthorizer,
                            extendAnalysisFarm: () => {
                                linked = true;
                                return okAsync([]);
                            },
                        }),
                        { session: session(), planId: PLAN_ID, newestRunId: "r9" },
                    )
                )._unsafeUnwrapErr();

                expect(refusal).toEqual({ type: "run_not_found", runId: "r9" });
                expect(linked).toBe(false);
                expect(await runRows()).toEqual([]);
            });

            it("makes the view stale when a run starts and ends during the link pass", async () => {
                await seedPlan(planWithPackages);
                const { launcher, launches } = fakeLauncher(pool);
                const racing: LaunchPlanRunDeps["extendAnalysisFarm"] = (_analysisId, queries) =>
                    ResultAsync.fromSafePromise(endedRun("r2")).map(() =>
                        queries.map((q) => ({ kind: "linked" as const, spelling: q.spelling, version: "1.0.0" })),
                    );

                const launch = (
                    await launchPlanRun(deps({ runLauncher: launcher, extendAnalysisFarm: racing }), {
                        session: session(),
                        planId: PLAN_ID,
                        newestRunId: null,
                    })
                )._unsafeUnwrap();

                expect(launch).toEqual({ runId: "r2", started: false });
                expect(launches).toHaveLength(0);
                expect((await runRows()).map((row) => row.run_id)).toEqual(["r2"]);
            });

            it("starts one run for two launches with one view, and the second launch waits for the commit of the first", async () => {
                await seedPlan(validPlan);
                let reachedInsert!: () => void;
                const insertReached = new Promise<void>((resolve) => (reachedInsert = resolve));
                let releaseInsert!: () => void;
                const insertGate = new Promise<void>((resolve) => (releaseInsert = resolve));
                const gated = interceptingPool(pool, async (text) => {
                    // The insert of the run agent comes after the insert of the run, thus the row is there and not committed.
                    if (!text.includes("INSERT INTO cortex_analysis_threads")) return undefined;
                    reachedInsert();
                    await insertGate;
                    return undefined;
                });

                const first = launchPlanRun(deps({ pool: gated, runLauncher: fakeLauncher(gated).launcher }), {
                    session: session(),
                    planId: PLAN_ID,
                    newestRunId: null,
                });
                await insertReached;
                const second = launchPlanRun(deps(), { session: session(), planId: PLAN_ID, newestRunId: null });
                // The gate arms a wait that the abort of the settled race retires, so no timer of the loser outlives the test.
                const gate = new AbortController();
                const settled = await Promise.race([
                    second.match(
                        () => "settled",
                        () => "settled",
                    ),
                    sleep(200, undefined, { signal: gate.signal }).then(() => "waiting"),
                ]);
                gate.abort();
                releaseInsert();
                const firstLaunch = (await first)._unsafeUnwrap();
                const secondLaunch = (await second)._unsafeUnwrap();

                expect(settled).toBe("waiting");
                expect(firstLaunch.started).toBe(true);
                expect(secondLaunch).toEqual({ runId: firstLaunch.runId, started: false });
                expect((await runRows()).map((row) => row.run_id)).toEqual([firstLaunch.runId]);
            });

            it("gives the new run a start later than the newest start when the clock of the host is behind", async () => {
                await seedPlan(validPlan);
                const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
                await endedRun("r1", future);

                const launch = (await launchPlanRun(deps(), { session: session(), planId: PLAN_ID, newestRunId: "r1" }))._unsafeUnwrap();

                expect(launch.started).toBe(true);
                const newest = (await queryNewestPlanRun(pool, { analysisId: ANALYSIS_ID, planId: PLAN_ID }))._unsafeUnwrap();
                expect(newest?.runId).toBe(launch.runId);
                const newestStartedAt = newest?.startedAt;
                if (newestStartedAt === undefined) throw new Error("the newest run start is absent");
                expect(newestStartedAt > future).toBe(true);
            });
        });
    });

    describe("the plan mode of execute_analysis", () => {
        function toolFor(over: Partial<LaunchPlanRunDeps> = {}, emitted: unknown[] = []) {
            const tool = executeAnalysisTool(deps(over));
            return { run: () => tool.execute({ mode: "plan", planId: PLAN_ID }, fakeContext("tool-call-1", emitted)) };
        }

        it("fails the call with the plan-not-found error for an unknown plan, and reserves no run", async () => {
            await expect(toolFor().run()).rejects.toBeInstanceOf(PlanNotFoundError);
            expect(await runRows()).toEqual([]);
        });

        it("fails the call with the malformed and the validation errors of a stored plan", async () => {
            await seedPlan({ steps: "not a list" });
            await expect(toolFor().run()).rejects.toBeInstanceOf(PlanMalformedError);

            await seedPlan({ ...validPlan, steps: [makeStep("a", ["b"]), makeStep("b", ["a"])] }, "pln-0000000b");
            const tool = executeAnalysisTool(deps());
            const failure = await tool.execute({ mode: "plan", planId: "pln-0000000b" }, fakeContext()).catch((error: unknown) => error);

            if (!(failure instanceof PlanValidationError)) throw new Error("the call fails with PlanValidationError");
            expect(failure.errors.length).toBeGreaterThan(0);
        });

        it("fails the call with the agent error, and the message names the step and the agent", async () => {
            await seedPlan({ ...validPlan, steps: [{ ...makeStep("step-a"), agent: "bulk-transcriptomics-agent" }] });

            await expect(toolFor({ runAuthorizer: throwingAuthorizer }).run()).rejects.toThrow(PlanAgentUnavailableError);
            await expect(toolFor({ runAuthorizer: throwingAuthorizer }).run()).rejects.toThrow('step step-a names "bulk-transcriptomics-agent"');
            expect(await runRows()).toEqual([]);
        });

        it("fails the call with the message that names the template that is not shared and its owner", async () => {
            await seedPlan({ ...validPlan, steps: [{ ...makeStep("step-a"), kind: "template", template: "custom/my-de@1" }] });

            await expect(toolFor({ services: testCatalogServices(UNSHARED_TEMPLATE_CATALOG), runAuthorizer: throwingAuthorizer }).run()).rejects.toThrow(
                "This plan uses the template 'my-de'. Ada Lovelace must give you access to it.",
            );
            expect(await runRows()).toEqual([]);
        });

        it("fails the call with the package error, and the message names the missing entry", async () => {
            await seedPlan(planWithPackages);
            const run = toolFor({
                runAuthorizer: throwingAuthorizer,
                extendAnalysisFarm: (_analysisId, queries) =>
                    okAsync(queries.map((q) => ({ kind: "absent" as const, spelling: q.spelling, acquisitionPossible: true }))),
            }).run;

            await expect(run()).rejects.toThrow(PlanPackagesMissingError);
            await expect(run()).rejects.toThrow("scanpy");
            expect(await runRows()).toEqual([]);
        });

        it("gives the error result of the authorization refusal and of the refusal with the suspend flag", async () => {
            await seedPlan(validPlan);
            const refusing: RunAuthorizer = { ...throwingAuthorizer, authorize: () => errAsync({ reason: "mint refused", suspend: false }) };
            const unavailable: RunAuthorizer = {
                ...throwingAuthorizer,
                authorize: () => errAsync({ reason: "identity_unavailable", suspend: false, transient: true }),
            };
            const expired: RunAuthorizer = {
                ...throwingAuthorizer,
                authorize: () => errAsync({ reason: "credential_expired", suspend: false, credential: true }),
            };
            const suspending: RunAuthorizer = { ...throwingAuthorizer, authorize: () => errAsync({ reason: "no_funds", suspend: true }) };

            expect((await toolFor({ runAuthorizer: refusing }).run())._unsafeUnwrapErr()).toEqual({
                error: "The run was not authorized: mint refused",
                retryable: false,
            });
            expect((await toolFor({ runAuthorizer: unavailable }).run())._unsafeUnwrapErr()).toEqual({
                error: "The run was not authorized: identity_unavailable",
                retryable: true,
            });
            expect((await toolFor({ runAuthorizer: expired }).run())._unsafeUnwrapErr()).toEqual({
                error: "The run was not authorized: credential_expired",
                retryable: false,
            });
            expect((await toolFor({ runAuthorizer: suspending }).run())._unsafeUnwrapErr()).toEqual({
                error: "The host refused the run: no_funds",
                retryable: false,
            });
        });

        it("fails the call with the collision on the cause when no run holds the slot after it", async () => {
            await seedPlan(validPlan);
            const colliding = poolFailingOn(pool, (text) => (text.includes("INSERT INTO cortex_runs") ? activePlanViolation() : undefined));

            await expect(toolFor({ pool: colliding, runLauncher: fakeLauncher(colliding).launcher }).run()).rejects.toMatchObject({
                cause: { type: "constraint_violation", constraint: "idx_cortex_runs_active_plan" },
            });
        });

        it("wraps a failed read of the store as before, with the DbError on the cause", async () => {
            await seedPlan(validPlan);
            const flaky = poolFailingOn(pool, (text) => (text.includes("SELECT p.plan FROM cortex_plans") ? new Error("read boom") : undefined));

            const failure = await toolFor({ pool: flaky })
                .run()
                .catch((error: unknown) => error);

            const failureError = errorOf(failure);
            if (failureError === undefined) throw new Error("the call fails with an Error");
            expect(failureError.cause).toMatchObject({ type: "query_failed", op: "plans.loadPlan" });
        });

        it("runs a plan again after its run ended", async () => {
            await seedPlan(validPlan);
            (await insertRun(pool, { runId: "r1", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID }))._unsafeUnwrap();
            (await updateRunStatus(pool, "r1", "completed"))._unsafeUnwrap();

            const result = (await toolFor().run())._unsafeUnwrap();

            expect(result.status).toBe("in_progress");
            expect(result.runId).not.toBe("r1");
            expect((await runRows()).map((row) => row.run_id)).toContain(result.runId);
        });

        it("fails the call with the message of the start that failed", async () => {
            await seedPlan(validPlan);
            await expect(toolFor({ runLauncher: fakeLauncher(pool, { failsToStart: true }).launcher }).run()).rejects.toThrow("The run did not start");
        });

        it("emits the run card and gives in_progress for a new run and for the active run", async () => {
            await seedPlan(validPlan);
            const emitted: unknown[] = [];
            const run = toolFor({}, emitted).run;

            const first = (await run())._unsafeUnwrap();
            const second = (await run())._unsafeUnwrap();

            expect(first.status).toBe("in_progress");
            expect(second).toEqual({ runId: first.runId, agent: first.agent, status: "in_progress" });
            expect(emitted).toMatchObject([
                { type: "data-run-card", data: { runId: first.runId, planId: PLAN_ID } },
                { type: "data-run-card", data: { runId: first.runId, planId: PLAN_ID } },
            ]);
            expect(await runRows()).toHaveLength(1);
        });
    });
});
