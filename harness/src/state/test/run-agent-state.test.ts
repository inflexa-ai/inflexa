/**
 * The state of the run agent: the migration, the run agent and the step instances of a run with their handles, and the
 * decisions of a run.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { captureMetrics } from "../../__tests__/setup/metrics.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { withTransaction } from "../../lib/db-result.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { readAttention } from "../../app/attention.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { createThreadStore } from "../../memory/thread-store.js";
import {
    insertRunAgent,
    resolveChatTarget,
    runAgentOfRun,
    runAgentsOfThread,
    runAgentThreadIdOf,
    startStepInstance,
    stepInstanceOf,
    stepInstancesOfRuns,
} from "../agent-instances.js";
import { initCortexState } from "../init.js";
import { decisionsOf, recordRunDecision, recordRunDecisionCounted, type RunDecisionInput } from "../run-decisions.js";
import { forgetMigrationsForReplay } from "./migration-replay.js";

let pool: Pool;
let drop: () => Promise<void>;
let counter = 0;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("run_agent_state"));
});

afterAll(async () => {
    await drop();
});

/** A conversation thread of a new analysis, and a run of the analysis with its run agent. */
async function runOf(runId: string): Promise<{ analysisId: string; threadId: string; runThreadId: string }> {
    counter += 1;
    const analysisId = `a-run-agent-${counter}`;
    const threadId = `chat-run-agent-${counter}`;
    const now = new Date().toISOString();
    await pool.query("INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', $2, $2)", [analysisId, now]);
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, $2, 'u-1')", [threadId, analysisId]);
    unwrapOrThrow(await withTransaction(pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })));
    return { analysisId, threadId, runThreadId: runAgentThreadIdOf(runId) };
}

describe("the migration of the run agent", () => {
    it("makes the run column, the outcome column, and the decisions with their index, and a second run changes nothing", async () => {
        const columns = async (): Promise<string[]> =>
            (
                await pool.query<{ column_name: string }>(
                    "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_analysis_threads' AND column_name IN ('run_id', 'run_outcome') ORDER BY column_name",
                )
            ).rows.map((row) => row.column_name);
        const indexes = async (): Promise<string[]> =>
            (
                await pool.query<{ indexname: string }>(
                    "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'cortex_run_decisions' ORDER BY indexname",
                )
            ).rows.map((row) => row.indexname);
        expect(await columns()).toEqual(["run_id", "run_outcome"]);
        const before = await indexes();
        expect(before).toContain("idx_cortex_run_decisions_run");

        await forgetMigrationsForReplay(pool);
        await initCortexState(pool);

        expect(await columns()).toEqual(["run_id", "run_outcome"]);
        expect(await indexes()).toEqual(before);
    });
});

describe("the run agent and its steps", () => {
    it("gives the run agent the handle run- and the first 8 hex digits of the run id, with no parent thread", async () => {
        const { runThreadId } = await runOf("3f9a1c2e-7d2f-4b00-8c2b-3a5d9e0f1b22");

        const agent = unwrapOrThrow(await runAgentOfRun(pool, "3f9a1c2e-7d2f-4b00-8c2b-3a5d9e0f1b22"));

        expect(agent).toMatchObject({
            threadId: runThreadId,
            handle: "run-3f9a1c2e",
            parentThreadId: null,
            kind: "run",
            runId: "3f9a1c2e-7d2f-4b00-8c2b-3a5d9e0f1b22",
        });
    });

    it("keeps one run agent when the launch inserts it again", async () => {
        const runId = "4a0b2d3f-0000-4000-8000-000000000001";
        const { analysisId, runThreadId } = await runOf(runId);

        unwrapOrThrow(await withTransaction(pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })));

        expect(unwrapOrThrow(await runAgentOfRun(pool, runId))?.threadId).toBe(runThreadId);
        const { rows } = await pool.query("SELECT 1 FROM cortex_analysis_threads WHERE run_id = $1 AND thread_type = 'run'", [runId]);
        expect(rows).toHaveLength(1);
    });

    it("resolves a run handle in the analysis, and refuses a step handle from a chat as not_a_child", async () => {
        const { analysisId, threadId, runThreadId } = await runOf("5b1c3e4f-0000-4000-8000-000000000002");
        const step = unwrapOrThrow(await startStepInstance(pool, { runThreadId, stepId: "T1S2" }));

        expect(step).toMatchObject({ handle: "T1S2", key: "T1S2", kind: "step", parentThreadId: runThreadId, runId: "5b1c3e4f-0000-4000-8000-000000000002" });
        expect(unwrapOrThrow(await stepInstanceOf(pool, runThreadId, "T1S2"))?.threadId).toBe(step.threadId);
        expect(unwrapOrThrow(await resolveChatTarget(pool, { analysisId, parentThreadId: threadId, handle: "run-5b1c3e4f" }))).toMatchObject({
            kind: "instance",
            instance: { threadId: runThreadId },
        });
        expect(unwrapOrThrow(await resolveChatTarget(pool, { analysisId, parentThreadId: threadId, handle: "T1S2" }))).toEqual({ kind: "not_a_child" });
        expect(unwrapOrThrow(await resolveChatTarget(pool, { analysisId, parentThreadId: threadId, handle: "run-00000000" }))).toEqual({ kind: "none" });
    });

    it("does not resolve the run handle of another analysis", async () => {
        await runOf("6c2d4f50-0000-4000-8000-000000000003");
        const other = await runOf("7d3e5061-0000-4000-8000-000000000004");

        expect(unwrapOrThrow(await resolveChatTarget(pool, { analysisId: other.analysisId, parentThreadId: other.threadId, handle: "run-6c2d4f50" }))).toEqual({
            kind: "none",
        });
    });
});

describe("the run agents of a chat", () => {
    it("lists a subscribed run agent with its steps, a step that asks as asking, and the attention of its ask on the run agent thread", async () => {
        const runId = "9f507283-0000-4000-8000-000000000006";
        const { analysisId, threadId, runThreadId } = await runOf(runId);
        await pool.query(
            "INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at) VALUES ($1, $2, 'executeAnalysis', 'running', now())",
            [runId, analysisId],
        );
        await pool.query("INSERT INTO cortex_run_subscriptions (run_id, thread_id, mode) VALUES ($1, $2, 'wake')", [runId, threadId]);
        const step = unwrapOrThrow(await startStepInstance(pool, { runThreadId, stepId: "T1S1" }));
        await pool.query("UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-1', pending_ask_question = 'Which column?' WHERE thread_id = $1", [
            step.threadId,
        ]);
        await pool.query("UPDATE cortex_analysis_threads SET pending_ask_id = 'ask-2', pending_ask_question = 'Keep C3?' WHERE thread_id = $1", [runThreadId]);

        const agents = unwrapOrThrow(await runAgentsOfThread(pool, { analysisId, threadId }));
        const steps = unwrapOrThrow(
            await stepInstancesOfRuns(
                pool,
                agents.map((agent) => agent.instance.threadId),
            ),
        );
        const attention = unwrapOrThrow(await readAttention(pool, defaultKindRegistry(), runThreadId));
        const chatAttention = unwrapOrThrow(await readAttention(pool, defaultKindRegistry(), threadId));

        expect(agents.map((agent) => [agent.instance.handle, agent.runId, agent.runStatus])).toEqual([["run-9f507283", runId, "running"]]);
        expect(steps.map((found) => [found.handle, found.state])).toEqual([["T1S1", "asking"]]);
        expect(attention).toMatchObject({ reason: "approval", what: "Keep C3?", workId: runId });
        expect(chatAttention).toBeNull();
    });

    it("leaves the run agent and its steps out of the sessions of the analysis", async () => {
        const { analysisId, threadId, runThreadId } = await runOf("a0618394-0000-4000-8000-000000000007");
        unwrapOrThrow(await startStepInstance(pool, { runThreadId, stepId: "T1S1" }));

        const page = unwrapOrThrow(await createThreadStore(pool).listThreads({ analysisId }));

        expect(page.threads.map((thread) => thread.threadId)).toEqual([threadId]);
    });
});

describe("the decisions of a run", () => {
    it("writes one row for one call, also when the call runs again, and gives the rows in their order", async () => {
        const runId = "8e4f6172-0000-4000-8000-000000000005";
        const decision = { runId, kind: "step_ask", stepId: "T1S1", actor: "step", latitude: "fixed", detail: { question: "Which column?" } } as const;

        expect(unwrapOrThrow(await recordRunDecision(pool, { ...decision, callKey: "step-thread:call-1" }))).toBe(true);
        expect(unwrapOrThrow(await recordRunDecision(pool, { ...decision, callKey: "step-thread:call-1" }))).toBe(false);
        unwrapOrThrow(await recordRunDecision(pool, { ...decision, kind: "step_ask_answered", actor: "run-agent", callKey: "run-thread:call-2:answered" }));

        const rows = unwrapOrThrow(await decisionsOf(pool, runId));
        expect(rows.map((row) => [row.kind, row.actor, row.stepId])).toEqual([
            ["step_ask", "step", "T1S1"],
            ["step_ask_answered", "run-agent", "T1S1"],
        ]);
        expect(rows[0]?.detail).toEqual({ question: "Which column?" });
    });

    it("gives the rows of one escalation in order, and counts each new row once with its kind, latitude, and actor", async () => {
        const runId = "9f507283-0000-4000-8000-000000000006";
        const capture = captureMetrics();
        try {
            const base = { runId, latitude: "adapt", stepId: "T2S1" } as const;
            const stepAsk: RunDecisionInput = { ...base, callKey: "step:call-1", kind: "step_ask", actor: "step", detail: { question: "Which organism?" } };
            const escalation: RunDecisionInput[] = [
                stepAsk,
                { ...base, callKey: "run:call-2", kind: "run_ask_hard", actor: "run-agent", detail: { question: "Which organism?" } },
                { ...base, callKey: "run:call-2:answered", kind: "answered_by_person", actor: "person", detail: { answer: "Mouse." } },
                { ...base, callKey: "run:call-3:answered", kind: "step_ask_answered", actor: "run-agent", detail: { answer: "Mouse." } },
            ];
            for (const decision of escalation) unwrapOrThrow(await recordRunDecisionCounted(pool, decision));
            expect(unwrapOrThrow(await recordRunDecisionCounted(pool, stepAsk))).toBe(false);

            const rows = unwrapOrThrow(await decisionsOf(pool, runId));
            expect(rows.map((row) => row.kind)).toEqual(["step_ask", "run_ask_hard", "answered_by_person", "step_ask_answered"]);
            expect(rows.map((row) => row.seq)).toEqual([...rows.map((row) => row.seq)].sort((a, b) => a - b));

            const counted = await capture.sums("inflexa.run.decisions");
            expect(counted).toEqual([
                [{ kind: "step_ask", latitude: "adapt", actor: "step" }, 1],
                [{ kind: "run_ask_hard", latitude: "adapt", actor: "run-agent" }, 1],
                [{ kind: "answered_by_person", latitude: "adapt", actor: "person" }, 1],
                [{ kind: "step_ask_answered", latitude: "adapt", actor: "run-agent" }, 1],
            ]);
        } finally {
            await capture.dispose();
        }
    });
});
