/**
 * The `watch` tool against the runs of an analysis and the subscriptions of the threads.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { createCallLock } from "../../loop/call-lock.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { subscribersOf } from "../../state/run-subscriptions.js";
import { insertRun, updateRunStatus } from "../../state/runs.js";
import type { ToolContext } from "../define-tool.js";
import { createWatchTool } from "../watch.js";

let pool: Pool;
let drop: () => Promise<void>;

const RUN_ID = "3f9a1c2e-0000-4000-8000-000000000001";

beforeEach(async () => {
    ({ pool, drop } = await withSchema("watch-tool"));
    (await upsertAnalysis(pool, "a1", null))._unsafeUnwrap();
    (await insertRun(pool, { runId: RUN_ID, analysisId: "a1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

const ctx: ToolContext = {
    invocationId: "call-1",
    session: makeSession({ scope: { kind: "analysis", analysisId: "a1", threadId: "t2" } }),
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
        const other = { ...ctx, session: makeSession({ scope: { kind: "analysis", analysisId: "a2", threadId: "t2" } }) };
        const result = await createWatchTool(pool).execute({ run: RUN_ID }, other);
        expect(result._unsafeUnwrapErr().error).toContain("No run of this analysis");
    });
});
