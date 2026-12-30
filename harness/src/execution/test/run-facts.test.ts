/** The facts of the end of a run, from its rows (provenance-recorder spec, rules E4 and E12), against a real database. */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger, silentLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { ProvFact } from "../../provenance/event-map.js";
import { insertRun, updateRunStatus } from "../../state/runs.js";
import type { StepExecutionRow } from "../../state/schema.js";
import { insertStepExecution, queryStepsByRun, recordStepModels, seedStepExecutions, updateStepExecution } from "../../state/step-executions.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../workspace/project-view.js";
import { runEndFacts, sourceFoldersOf } from "../run-facts.js";

setDefaultTimeout(60_000);

const analysisId = "aaaaaaaa-0000-4000-8000-000000000001";
const runId = "11111111-0000-4000-8000-000000000001";
const startedAt = "2026-12-29T10:00:00.000Z";

let pool: Pool;
let drop: () => Promise<void>;
beforeEach(async () => {
    ({ pool, drop } = await withSchema("run_facts"));
});
afterEach(async () => {
    await drop();
});

async function startRun(userId: string | null, stepIds: readonly string[]): Promise<void> {
    (await insertRun(pool, { runId: "r0", analysisId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    (await insertRun(pool, { runId, analysisId, workflowName: "executeAnalysis", userId, startedAt }))._unsafeUnwrap();
    const rows = stepIds.map((stepId) => ({ runId, stepId, analysisId, wave: 0, agentId: "analyst", reusedFromRunId: stepId === "reused" ? "r0" : undefined }));
    (await seedStepExecutions(pool, rows))._unsafeUnwrap();
}

let startedSteps = 0;
afterEach(() => {
    startedSteps = 0;
});

async function runStep(stepId: string, status: "completed" | "failed" | "blocked" | "canceled"): Promise<StepExecutionRow> {
    (await insertStepExecution(pool, { runId, stepId, analysisId, wave: 0, agentId: "analyst" }))._unsafeUnwrap();
    (await recordStepModels(pool, { runId, stepId, models: [{ model: `model-of-${stepId}` }] }))._unsafeUnwrap();
    (await updateStepExecution(pool, runId, stepId, { status, durationMs: 1234 }))._unsafeUnwrap();
    // The steps come in the order of their starts, and two steps of a fast test can start in one millisecond.
    startedSteps += 1;
    await pool.query("UPDATE cortex_step_executions SET started_at = $3 WHERE run_id = $1 AND step_id = $2", [
        runId,
        stepId,
        new Date(Date.parse(startedAt) + startedSteps * 1_000),
    ]);
    const row = (await queryStepsByRun(pool, runId))._unsafeUnwrap().find((step) => step.stepId === stepId);
    if (row === undefined) throw new Error(`no row for ${stepId}`);
    return row;
}

const endOf = (row: StepExecutionRow, status: "completed" | "failed" | "canceled"): ProvFact[] => [
    {
        type: "step_completed",
        analysisId,
        runId,
        stepId: row.stepId,
        status,
        models: [{ model: `model-of-${row.stepId}` }],
        durationMs: 1234,
        atMs: Date.parse(row.completedAt ?? ""),
    },
    { type: "step_reads", analysisId, runId, stepId: row.stepId, reads: "cut" },
];
const startFact = (userId: string | null): ProvFact => ({
    type: "run_started",
    analysisId,
    runId,
    userId,
    indexRootIds: "unknown",
    atMs: Date.parse(startedAt),
});

describe("the facts of the end of a run", () => {
    test("each step that the run started has its end, and no other step has one (scenario: A run ends by itself)", async () => {
        await startRun("u-42", ["done", "broken", "stuck", "cut", "never", "reused", "synthesis"]);
        const done = await runStep("done", "completed");
        const broken = await runStep("broken", "failed");
        const stuck = await runStep("stuck", "blocked");
        const cut = await runStep("cut", "canceled");
        await runStep("synthesis", "completed");
        (await updateStepExecution(pool, runId, "never", { status: "skipped" }))._unsafeUnwrap();

        (await updateRunStatus(pool, runId, "partial"))._unsafeUnwrap();

        const facts = (await runEndFacts(pool, runId, silentLogger, 1_800_000_000_000))._unsafeUnwrap();

        expect(facts.at(0)).toEqual(startFact("u-42"));
        expect(facts.at(-1)).toEqual({ type: "run_completed", analysisId, runId, endedBy: "body", status: "partial", atMs: 1_800_000_000_000 });
        expect(facts.slice(1, -1)).toEqual([...endOf(done, "completed"), ...endOf(broken, "failed"), ...endOf(stuck, "failed"), ...endOf(cut, "canceled")]);
    });

    test("with no end from the body, the row also says when the run ended, and the start names nobody when the row does not (rule E12)", async () => {
        await startRun(null, []);
        (await updateRunStatus(pool, runId, "canceled", "external_cancel"))._unsafeUnwrap();
        const { rows } = await pool.query<{ completed_at: string }>("SELECT completed_at FROM cortex_runs WHERE run_id = $1", [runId]);

        expect((await runEndFacts(pool, runId, silentLogger))._unsafeUnwrap()).toEqual([
            startFact(null),
            { type: "run_completed", analysisId, runId, endedBy: "external", status: "canceled", atMs: Date.parse(rows[0]?.completed_at ?? "") },
        ]);
    });

    test("a step row that no parse accepts costs the ends of the steps, and not the end of the run (scenario: A step row cannot be read)", async () => {
        await startRun("u-42", ["done", "odd"]);
        await runStep("done", "completed");
        await pool.query("UPDATE cortex_step_executions SET status = 'odd' WHERE step_id = 'odd'");
        (await updateRunStatus(pool, runId, "partial"))._unsafeUnwrap();
        const logger = createCapturingLogger();

        const facts = (await runEndFacts(pool, runId, logger, 1_800_000_000_000))._unsafeUnwrap();

        expect(facts).toEqual([startFact("u-42"), { type: "run_completed", analysisId, runId, endedBy: "body", status: "partial", atMs: 1_800_000_000_000 }]);
        expect(logger.records.map(({ level, fields }) => [level, fields.runId])).toEqual([["error", runId]]);
    });

    test("steps that the database does not give are an error, thus the end waits for them", async () => {
        await startRun("u-42", ["done"]);
        (await updateRunStatus(pool, runId, "partial"))._unsafeUnwrap();
        await pool.query("ALTER TABLE cortex_step_executions RENAME TO steps_away");

        expect((await runEndFacts(pool, runId, silentLogger, 1))._unsafeUnwrapErr().op).toBe("stepExecutions.queryStepsByRun");
    });

    test("a run with no end and an unknown run give an error, and no invented end", async () => {
        await startRun("u-42", []);

        for (const bodyEndedAtMs of [undefined, 1])
            expect((await runEndFacts(pool, runId, silentLogger, bodyEndedAtMs))._unsafeUnwrapErr().cause).toEqual(
                new RangeError(`the row of the run ${runId} has no end`),
            );
        expect((await runEndFacts(pool, "r9", silentLogger))._unsafeUnwrapErr().cause).toEqual(new RangeError("the run r9 has no row"));
    });
});

describe("the source folders of a run", () => {
    const folder = (indexRootId: string): ProjectView["project"]["indexRoots"][number] => ({
        indexRootId,
        name: indexRootId,
        root: { hostPath: `/roots/${indexRootId}` },
        protected: false,
    });
    const viewOf = (...ids: string[]): ProjectView => ({ ...EMPTY_PROJECT_VIEW, project: { ...EMPTY_PROJECT_VIEW.project, indexRoots: ids.map(folder) } });

    test("are the ids of the folders of the view", async () => {
        expect(await sourceFoldersOf(() => okAsync(viewOf("root-1", "root-2")), createCapturingLogger())).toEqual(["root-1", "root-2"]);
    });

    test.each([
        ["refuses", () => errAsync({ kind: "port_failed", cause: new Error("the service restarts") } as const), "the service restarts"],
        ["gives no answer", () => ResultAsync.fromSafePromise<ProjectView>(new Promise(() => undefined)), "no answer in 10 ms"],
    ])("are unknown when the host %s, and the log has one warning (scenario: The host does not give the folders)", async (_name, askView, message) => {
        const logger = createCapturingLogger();

        expect(await sourceFoldersOf(askView, logger, 10)).toBe("unknown");

        expect(logger.records).toHaveLength(1);
        expect(logger.records[0]?.level).toBe("warn");
        expect(JSON.stringify(logger.records[0]?.fields)).toContain(message);
    });
});
