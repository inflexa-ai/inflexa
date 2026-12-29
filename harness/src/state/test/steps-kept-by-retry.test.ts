/** The count of the completed plan steps that a retry of a run keeps, and which runs have a retry. */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { withSchemaBesideEngine } from "../../__tests__/setup/postgres.js";
import type { RunSession } from "../../auth/types.js";
import { RESUME_MESSAGE } from "../../workflows/pause.js";
import type { Querier } from "../db.js";
import { recordPause, type PauseRecord } from "../paused-work.js";
import { insertPlan } from "../plans.js";
import { insertRun, updateRunStatus } from "../runs.js";
import type { StepExecutionStatus } from "../../contracts/schemas/chat-parts.js";
import type { TerminalRunStatus } from "../schema.js";
import { countStepsKeptByRetry, seedStepExecutions } from "../step-executions.js";

let pool: Pool;
let drop: () => Promise<void>;
let rig: DbosTestRig;
/** The workflow rows of one test, which go after it, because `dbos.workflow_status` is shared. */
const workflows: string[] = [];

// The rig launches DBOS, which makes the `dbos` schema that the test of a pause reads.
beforeAll(async () => {
    rig = await setupDbosForTests("steps_kept_by_retry");
});

afterAll(async () => {
    await rig.drop();
});

beforeEach(async () => {
    ({ pool, drop } = await withSchemaBesideEngine("steps-kept-by-retry"));
});

afterEach(async () => {
    // The delete of a workflow row also deletes its messages.
    await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)", [workflows.splice(0)]);
    await drop();
});

type RunSeed = {
    readonly status?: TerminalRunStatus;
    readonly analysisId?: string;
    /** `false` gives a run with a NULL `plan_id`. */
    readonly planned?: boolean;
};

async function run(runId: string, { status, analysisId = "a1", planned = true }: RunSeed = {}): Promise<void> {
    const planId = planned ? (await insertPlan(pool, { analysisId, plan: {} }))._unsafeUnwrap() : null;
    (await insertRun(pool, { runId, analysisId, workflowName: "executeAnalysis", planId }))._unsafeUnwrap();
    if (status !== undefined) (await updateRunStatus(pool, runId, status))._unsafeUnwrap();
}

async function steps(runId: string, statusById: Record<string, StepExecutionStatus>, analysisId = "a1"): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status)
         SELECT $1, s.step_id, $4, 1, 'agent', s.status FROM unnest($2::text[], $3::text[]) AS s(step_id, status)`,
        [runId, Object.keys(statusById), Object.values(statusById), analysisId],
    );
}

async function kept(runIds: readonly string[], analysisId = "a1"): Promise<Record<string, number>> {
    return Object.fromEntries((await countStepsKeptByRetry(pool, analysisId, runIds))._unsafeUnwrap());
}

const runSession: RunSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
    provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
    runFrame: { runId: "run-1" },
    auth: {},
};

/** A live workflow of the run that waits in a pause. */
async function pausedWorkflow(runId: string, overrides: Partial<Pick<PauseRecord, "state" | "cause" | "retryAt" | "runSession">> = {}): Promise<PauseRecord> {
    const workflowId = rig.nextWorkflowId("kept-");
    workflows.push(workflowId);
    await pool.query("INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ($1, 'PENDING', 'steps-kept-test')", [workflowId]);
    const row: PauseRecord = {
        workflowId,
        workId: runId,
        workKind: "run",
        analysisId: "a1",
        userId: null,
        state: "paused",
        cause: { kind: "host", reason: "payment_required" },
        attempt: 0,
        topic: `pause:${workflowId}`,
        pausedAt: "2026-10-28T10:00:00.000Z",
        runSession,
        ...overrides,
    };
    (await recordPause(pool, row))._unsafeUnwrap();
    return row;
}

describe("the count of the steps that a retry keeps", () => {
    it("counts the completed plan steps of a failed, a partial, and a canceled run", async () => {
        const statuses = ["failed", "partial", "canceled"] as const;
        await run("source", { status: "partial" });
        for (const status of statuses) {
            await run(status);
            await steps(status, {
                done: "completed",
                "done-too": "completed",
                synthesis: "completed",
                pending: "pending",
                running: "running",
                failed: "failed",
                skipped: "skipped",
                canceled: "canceled",
                blocked: "blocked",
            });
            (
                await seedStepExecutions(pool, [{ runId: status, stepId: "reused", analysisId: "a1", wave: 1, agentId: "agent", reusedFromRunId: "source" }])
            )._unsafeUnwrap();
            (await updateRunStatus(pool, status, status))._unsafeUnwrap();
        }

        expect(await kept(statuses)).toEqual({ failed: 3, partial: 3, canceled: 3 });
    });

    it("gives 0 for a run with no completed plan step, with step rows or with none", async () => {
        await run("no-completed", { status: "failed" });
        await steps("no-completed", { s1: "failed", s2: "skipped", synthesis: "completed" });
        await run("no-row", { status: "failed" });

        expect(await kept(["no-completed", "no-row"])).toEqual({ "no-completed": 0, "no-row": 0 });
    });

    it("has no entry for a run that a retry refuses, or that the analysis does not hold", async () => {
        await run("completed", { status: "completed" });
        await run("running");
        await run("retrying");
        await pausedWorkflow("retrying", { state: "retrying", cause: { kind: "outage" }, retryAt: "2026-10-28T10:05:00.000Z" });
        await run("no-plan", { status: "failed", planned: false });
        await run("elsewhere", { status: "failed", analysisId: "a2" });
        const runIds = ["completed", "running", "retrying", "no-plan", "elsewhere"];
        for (const runId of runIds) await steps(runId, { s1: "completed" }, runId === "elsewhere" ? "a2" : "a1");

        expect(await kept([...runIds, "unknown"])).toEqual({});
    });

    it("counts a paused run until the resume message is sent", async () => {
        await run("paused");
        await steps("paused", { s1: "completed", s2: "running" });
        const waiting = await pausedWorkflow("paused");

        expect(await kept(["paused"])).toEqual({ paused: 1 });

        await DBOS.send(waiting.workflowId, RESUME_MESSAGE, waiting.topic, waiting.topic);

        expect(await kept(["paused"])).toEqual({});
    });

    it("has no entry for a running run whose pause holds no credential, or whose waiting workflow ended", async () => {
        await run("no-session");
        await pausedWorkflow("no-session", { runSession: undefined });
        await run("ended-workflow");
        const { workflowId } = await pausedWorkflow("ended-workflow");
        await pool.query("UPDATE dbos.workflow_status SET status = 'CANCELLED' WHERE workflow_uuid = $1", [workflowId]);

        expect(await kept(["no-session", "ended-workflow"])).toEqual({});
    });

    it("gives an empty map for an empty list, and sends no statement", async () => {
        const refusing: Querier = {
            query: () => Promise.reject(new Error("a statement was sent")),
        };

        expect((await countStepsKeptByRetry(refusing, "a1", []))._unsafeUnwrap()).toEqual(new Map());
    });
});
