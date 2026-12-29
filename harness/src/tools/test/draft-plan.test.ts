/** A plan is a draft of its chat until a run names it: what each tool answers to the person of the chat and to a second one. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { noDeadRun, recordingRunLauncher } from "../../__tests__/setup/run-launcher.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import { createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS } from "../../catalog/memory.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { insertRun, loadPlanRecord, queryWaitingPlans, upsertPlan } from "../../state/index.js";
import { makeToolContext } from "../__fixtures__/tool-context.js";
import type { ToolContext } from "../define-tool.js";
import { createExecuteAnalysisTool } from "../execute-analysis.js";
import { createReadPlanTool } from "../workspace/read-plan.js";
import { createShowTool } from "../display/show.js";
import { resolveReportAssetFromInstallation } from "../../report-render/asset-lookup.js";
import { makeFakeWorkspaceFs } from "../../agents/sandbox/__fixtures__/deps.js";

const ANALYSIS_ID = "a-draft";
const DRAFT = "pln-0000000a";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("draft_plan"));
    for (const user of ["u1", "u2"]) {
        (await createThreadStore(pool).createThread({ userId: user, threadId: `chat-${user}`, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
    }
    const plan = {
        title: "Differential expression",
        analytical_narrative: "why",
        created_at: "2026-01-01T00:00:00Z",
        steps: [
            {
                id: "T1S1",
                name: "Fit",
                track: "T1",
                step_type: "analysis",
                question: "Which genes differ?",
                acceptance_criteria: ["A table."],
                depends_on: [],
                agent: "analyst",
                packages: [],
                status: "pending",
                maxSteps: 10,
            },
        ],
    };
    (await upsertPlan(pool, { planId: DRAFT, analysisId: ANALYSIS_ID, threadId: "chat-u1", plan }))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

function contextOf(user: string, invocationId = `call-${user}`): { ctx: ToolContext; emitted: unknown[] } {
    const { ctx, emitted } = makeToolContext();
    const session = makeSession({ user, scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1", threadId: `chat-${user}` } });
    return { ctx: { ...ctx, invocationId, session }, emitted };
}

function executeTool(runAuthorizer: RunAuthorizer = createLocalRunAuthorizer()) {
    const { runLauncher, launches } = recordingRunLauncher(pool);
    const tool = createExecuteAnalysisTool(
        {
            pool,
            runAuthorizer,
            runLauncher,
            executeAnalysisWorkflow: () => Promise.reject(new Error("the launcher starts the workflow")),
            endDeadRun: noDeadRun,
            runModels: TEST_RUN_MODELS,
            services: testCatalogServices(createInMemoryCatalog()),
        },
        [],
    );
    return { tool, launches };
}

async function runOfDraft(): Promise<void> {
    (await insertRun(pool, { runId: "r-1", analysisId: ANALYSIS_ID, threadId: "chat-u1", workflowName: "executeAnalysis", planId: DRAFT }))._unsafeUnwrap();
    await pool.query("UPDATE cortex_runs SET status = 'completed' WHERE run_id = 'r-1'");
}

async function answersOf(user: string): Promise<{ found: boolean; shown: boolean; cards: number }> {
    const { ctx, emitted } = contextOf(user);
    const read = (await createReadPlanTool(pool).execute({ planId: DRAFT }, ctx))._unsafeUnwrap();
    const shown = (
        await createShowTool({ pool, workspaceFs: makeFakeWorkspaceFs(), resolveAsset: resolveReportAssetFromInstallation }).execute({ plan: DRAFT }, ctx)
    )._unsafeUnwrap();
    return { found: read.found, shown: shown.shown, cards: emitted.length };
}

describe("a draft plan and a second person", () => {
    it("reads and shows the draft to its person only, and the plan to each person after a run", async () => {
        expect(await answersOf("u1")).toEqual({ found: true, shown: true, cards: 1 });
        expect(await answersOf("u2")).toEqual({ found: false, shown: false, cards: 0 });
        await runOfDraft();
        expect(await answersOf("u2")).toEqual({ found: true, shown: true, cards: 1 });
    });

    it("starts no run of the draft for a second person, and starts one after a run", async () => {
        const { tool, launches } = executeTool();

        await expect(tool.execute({ mode: "plan", planId: DRAFT }, contextOf("u2").ctx)).rejects.toThrow(`Plan ${DRAFT} not found`);
        expect(launches).toEqual([]);

        await runOfDraft();
        const started = (await tool.execute({ mode: "plan", planId: DRAFT }, contextOf("u2").ctx))._unsafeUnwrap();
        expect(launches.map((launch) => launch.workflowId)).toEqual([started.runId]);
    });
});

describe("the ad hoc plan of a failed launch", () => {
    it("stays with its person, and never waits for an approval", async () => {
        const refusing: RunAuthorizer = { ...createLocalRunAuthorizer(), authorize: () => errAsync({ reason: "no funds", suspend: false }) };
        const { tool } = executeTool(refusing);

        const launched = await tool.execute({ mode: "adhoc", title: "Marker genes", request: "Compare the clusters" }, contextOf("u1").ctx);
        expect(launched._unsafeUnwrapErr().error).toContain("no funds");

        const { rows } = await pool.query<{ plan_id: string }>("SELECT plan_id FROM cortex_plans WHERE plan_id <> $1", [DRAFT]);
        const [adHoc] = rows;
        if (adHoc === undefined) throw new Error("the launch stored no plan");
        const titleFor = async (userId: string): Promise<unknown> =>
            (await loadPlanRecord(pool, adHoc.plan_id, { analysisId: ANALYSIS_ID, viewer: { userId } }))._unsafeUnwrap()?.plan;
        expect(await titleFor("u1")).toMatchObject({ title: "Marker genes" });
        expect(await titleFor("u2")).toBeUndefined();
        const waiting = (await queryWaitingPlans(pool, { analysisIds: [ANALYSIS_ID], userId: "u1", limit: 10 }))._unsafeUnwrap();
        expect(waiting.plans.map((plan) => plan.planId)).toEqual([DRAFT]);
    });

    it("is never the plan of a second person whose call gives the same plan id", async () => {
        const refusing: RunAuthorizer = { ...createLocalRunAuthorizer(), authorize: () => errAsync({ reason: "no funds", suspend: false }) };
        const input = { mode: "adhoc" as const, title: "Marker genes", request: "Compare the clusters" };
        const first = await executeTool(refusing).tool.execute(input, contextOf("u1", "call-same").ctx);
        expect(first._unsafeUnwrapErr().error).toContain("no funds");
        const { tool, launches } = executeTool();

        await expect(tool.execute({ ...input, title: "Other work" }, contextOf("u2", "call-same").ctx)).rejects.toThrow("could not be reloaded");
        expect(launches).toEqual([]);
    });
});
