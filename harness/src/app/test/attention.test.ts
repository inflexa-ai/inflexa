/**
 * The background item that an attention names: the promoted sub-agent whose workflow, or a workflow under it, asks or
 * pauses. The id is the `id` of the background item of the thread stream.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { backgroundOf } from "../../background/descriptor.js";
import { insertChildCall } from "../../background/call-rows.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { readAttention } from "../attention.js";

let pool: Pool;
let drop: () => Promise<void>;

const THREAD = "t-attention";
const CHILD = "turn-1-p1";

beforeEach(async () => {
    ({ pool, drop } = await withSchema("attention-work"));
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, 'a-1', 'u-1')", [THREAD]);
    unwrapOrThrow(
        await insertChildCall(pool, {
            callId: "turn-1:p1",
            threadId: THREAD,
            turnId: "turn-1",
            toolCallId: "p1",
            tool: "generate_plan",
            childWorkflowId: CHILD,
            executorId: "local",
        }),
    );
});

afterEach(async () => {
    await drop();
});

async function pendingAsk(workflowId: string): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_asks (id, analysis_id, thread_id, title, command, status, created_at, workflow_id)
         VALUES ($1, 'a-1', $2, 'Run the script', 'Rscript go.R', 'pending', $3, $4)`,
        [`ask-${workflowId}`, THREAD, new Date().toISOString(), workflowId],
    );
}

async function pausedWork(workflowId: string): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, thread_id, state, cause, attempt, topic, paused_at)
         VALUES ($1, 'turn-1', 'turn', 'a-1', $2, 'paused', '{"kind":"credential"}', 0, 'resume', now())`,
        [workflowId, THREAD],
    );
}

const attention = async () => unwrapOrThrow(await readAttention(pool, defaultKindRegistry(), THREAD));

describe("the background item of an attention", () => {
    it("names the call of the promoted child whose workflow asks, by the id of its background item", async () => {
        await pendingAsk(CHILD);

        const ids = unwrapOrThrow(await backgroundOf(pool, THREAD)).map((item) => item.id);
        expect(await attention()).toMatchObject({ reason: "approval", what: "Run the script", workId: "turn-1:p1" });
        expect(ids).toEqual(["turn-1:p1"]);
    });

    it("names the call of the promoted child whose sub-agent pauses", async () => {
        await pausedWork(`${CHILD}-s9`);

        expect(await attention()).toMatchObject({ reason: "approval", what: "credential", workId: "turn-1:p1" });
    });

    it("names no item when the turn itself asks", async () => {
        await pendingAsk("turn-1");

        const ask = await attention();
        expect(ask).toMatchObject({ reason: "approval" });
        expect(ask).not.toHaveProperty("workId");
    });
});
