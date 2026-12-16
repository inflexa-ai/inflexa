/**
 * The project of a thread: the turn that a person opens records it, a parent gives it to the instance thread that it
 * starts, and the thread store reads it, thus a turn that no person opens can build its scope.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { recordThreadProject } from "../active-turns.js";
import { insertRunAgent, runAgentThreadIdOf, startInstance, startStepInstance } from "../agent-instances.js";
import { upsertAnalysis } from "../analyses.js";
import { withTransaction } from "../../lib/db-result.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("thread-project"));
    (await upsertAnalysis(pool, "a1", null))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ threadId: "t1", analysisId: "a1", userId: "u1" }))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

async function projectOf(threadId: string): Promise<string | null | undefined> {
    return (await createThreadStore(pool).getThread(threadId))._unsafeUnwrap()?.projectId;
}

describe("the project of a thread", () => {
    it("reads null for a thread that no person opened a turn of", async () => {
        expect(await projectOf("t1")).toBeNull();
    });

    it("records the project of the scope of the turn that a person opens, and the next open of another project replaces it", async () => {
        (await recordThreadProject(pool, "t1", "p1"))._unsafeUnwrap();
        expect(await projectOf("t1")).toBe("p1");

        (await recordThreadProject(pool, "t1", "p2"))._unsafeUnwrap();
        expect(await projectOf("t1")).toBe("p2");
        const listed = (await createThreadStore(pool).listThreads({ analysisId: "a1" }))._unsafeUnwrap();
        expect(listed.threads.map((thread) => [thread.threadId, thread.projectId])).toEqual([["t1", "p2"]]);
    });

    it("refuses a project id that is not a safe id", async () => {
        const recorded = await recordThreadProject(pool, "t1", "../p1");
        expect(recorded._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_analysis_threads_project_id_check" });
    });

    it("gives the project of the parent to an instance thread that the parent starts", async () => {
        const planner = (
            await startInstance(pool, { analysisId: "a1", projectId: "p1", parentThreadId: "t1", kind: "planner", startId: "call-1" })
        )._unsafeUnwrap();

        expect(await projectOf(planner.threadId)).toBe("p1");
    });

    it("gives the project of a run agent to the instance thread of each step that it starts", async () => {
        (await withTransaction(pool, "test.runAgent", (client) => insertRunAgent(client, { runId: "run-1", analysisId: "a1", userId: "u1" })))._unsafeUnwrap();
        const runThreadId = runAgentThreadIdOf("run-1");
        (await recordThreadProject(pool, runThreadId, "p1"))._unsafeUnwrap();

        const step = (await startStepInstance(pool, { runThreadId, stepId: "S1" }))._unsafeUnwrap();

        expect(await projectOf(step.threadId)).toBe("p1");
    });
});
