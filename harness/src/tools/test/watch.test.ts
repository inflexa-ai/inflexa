/**
 * The `watch` tool against the runs of an analysis and the subscriptions of the threads.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { createCallLock } from "../../loop/call-lock.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { putStepWatched } from "../../inbox/run-items.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { stepWatchersOf, subscribersOf } from "../../state/run-subscriptions.js";
import { seedStepExecutions, updateStepExecution } from "../../state/step-executions.js";
import { insertRun, updateRunStatus } from "../../state/runs.js";
import type { ToolContext } from "../define-tool.js";
import { createWatchTool } from "../watch.js";

let pool: Pool;
let drop: () => Promise<void>;

const RUN_ID = "3f9a1c2e-0000-4000-8000-000000000001";

beforeEach(async () => {
    ({ pool, drop } = await withSchema("watch-tool"));
    (await upsertAnalysis(pool, "a1"))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ threadId: "t2", analysisId: "a1", userId: "user-001" }))._unsafeUnwrap();
    (await insertRun(pool, { runId: RUN_ID, analysisId: "a1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
    (
        await seedStepExecutions(pool, [
            { runId: RUN_ID, stepId: "T1S1", analysisId: "a1", wave: 0, agentId: "analyst" },
            { runId: RUN_ID, stepId: "T1S2", analysisId: "a1", wave: 1, agentId: "analyst" },
        ])
    )._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

const ctx: ToolContext = {
    by: { model: "test-model" },
    invocationId: "call-1",
    session: makeSession({ scope: { kind: "analysis", analysisId: "a1", projectId: "p1", threadId: "t2" } }),
    signal: new AbortController().signal,
    callLock: createCallLock(),
    emit: () => undefined,
};

describe("watch", () => {
    it("subscribes the thread to a running run by the handle of its run agent, with the mode wake", async () => {
        const result = (await createWatchTool(pool).execute({ run: "run-3f9a1c2e" }, ctx))._unsafeUnwrap();
        expect(result).toEqual({ runId: RUN_ID, agent: "run-3f9a1c2e", status: "running", watching: true });
        expect((await subscribersOf(pool, RUN_ID))._unsafeUnwrap()).toEqual([{ threadId: "t2", mode: "wake" }]);
    });

    it("does not subscribe to a run that ended, and names its status", async () => {
        (await updateRunStatus(pool, RUN_ID, "completed"))._unsafeUnwrap();
        const result = (await createWatchTool(pool).execute({ run: RUN_ID }, ctx))._unsafeUnwrap();
        expect(result).toMatchObject({ runId: RUN_ID, status: "completed", watching: false });
        expect((await subscribersOf(pool, RUN_ID))._unsafeUnwrap()).toEqual([]);
    });

    it("refuses a name that no run of the analysis has", async () => {
        const result = await createWatchTool(pool).execute({ run: "run-00000000" }, ctx);
        expect(result._unsafeUnwrapErr().error).toContain("No run of this analysis has the id or the handle run-00000000");
    });

    it("refuses a run of a different analysis", async () => {
        const other = { ...ctx, session: makeSession({ scope: { kind: "analysis", analysisId: "a2", projectId: "p1", threadId: "t2" } }) };
        const result = await createWatchTool(pool).execute({ run: RUN_ID }, other);
        expect(result._unsafeUnwrapErr().error).toContain("No run of this analysis");
    });

    it("watches one step, and the end of the step puts an item that wakes the watching thread", async () => {
        const result = (await createWatchTool(pool).execute({ run: "run-3f9a1c2e", step: "T1S2" }, ctx))._unsafeUnwrap();
        expect(result).toEqual({ runId: RUN_ID, agent: "run-3f9a1c2e", step: "T1S2", event: "ended", status: "pending", watching: true });
        expect((await stepWatchersOf(pool, { runId: RUN_ID, stepId: "T1S2", event: "ended" }))._unsafeUnwrap()).toEqual(["t2"]);
        expect((await subscribersOf(pool, RUN_ID))._unsafeUnwrap()).toEqual([]);

        const woken = (
            await putStepWatched(pool, defaultKindRegistry(), {
                runId: RUN_ID,
                stepId: "T1S2",
                event: "ended",
                payload: { runId: RUN_ID, stepId: "T1S2", status: "completed" },
                runThreadId: "run-thread",
            })
        )._unsafeUnwrap();
        expect(woken).toEqual(["t2"]);
        const { rows } = await pool.query<{ item_id: string; wake: boolean }>("SELECT item_id, wake FROM cortex_inbox_items WHERE thread_id = 't2'");
        expect(rows).toEqual([{ item_id: `step.ended:${RUN_ID}:T1S2:t2`, wake: true }]);
    });

    it("watches the start of a pending step, and the start puts an item that wakes the watching thread", async () => {
        const result = (await createWatchTool(pool).execute({ run: RUN_ID, step: "T1S2", event: "started" }, ctx))._unsafeUnwrap();
        expect(result).toMatchObject({ step: "T1S2", event: "started", status: "pending", watching: true });
        expect((await stepWatchersOf(pool, { runId: RUN_ID, stepId: "T1S2", event: "ended" }))._unsafeUnwrap()).toEqual([]);

        const woken = (
            await putStepWatched(pool, defaultKindRegistry(), {
                runId: RUN_ID,
                stepId: "T1S2",
                event: "started",
                payload: { runId: RUN_ID, stepId: "T1S2" },
                runThreadId: "run-thread",
            })
        )._unsafeUnwrap();
        expect(woken).toEqual(["t2"]);
        const { rows } = await pool.query<{ item_id: string; wake: boolean }>("SELECT item_id, wake FROM cortex_inbox_items WHERE thread_id = 't2'");
        expect(rows).toEqual([{ item_id: `step.started:${RUN_ID}:T1S2:t2`, wake: true }]);
    });

    it("does not watch the start of a step that runs", async () => {
        (await updateStepExecution(pool, RUN_ID, "T1S2", { status: "running" }))._unsafeUnwrap();
        const result = (await createWatchTool(pool).execute({ run: RUN_ID, step: "T1S2", event: "started" }, ctx))._unsafeUnwrap();
        expect(result).toMatchObject({ step: "T1S2", event: "started", status: "running", watching: false, note: "The step started already." });
        expect((await stepWatchersOf(pool, { runId: RUN_ID, stepId: "T1S2", event: "started" }))._unsafeUnwrap()).toEqual([]);
    });

    it("does not watch a step that ended, and refuses a step that the run does not have", async () => {
        (await updateStepExecution(pool, RUN_ID, "T1S1", { status: "completed" }))._unsafeUnwrap();
        const ended = (await createWatchTool(pool).execute({ run: RUN_ID, step: "T1S1" }, ctx))._unsafeUnwrap();
        expect(ended).toMatchObject({ step: "T1S1", status: "completed", watching: false });
        const missing = await createWatchTool(pool).execute({ run: RUN_ID, step: "T9S9" }, ctx);
        expect(missing._unsafeUnwrapErr().error).toContain("The run run-3f9a1c2e has no step T9S9");
    });
});
