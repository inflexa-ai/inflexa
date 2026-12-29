import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { withTransaction } from "../../lib/db-result.js";
import { insertRunAgent, runAgentThreadIdOf } from "../../state/agent-instances.js";
import { createPool } from "../../lib/storage.js";
import { createSuggestAnswerTool, openRunAsksOf, openRunAsksOfRuns, type RunAskDetail } from "../run-asks.js";

const RUN_A = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RUN_B = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ANALYSIS_A = "analysis-a";
const ANALYSIS_B = "analysis-b";

describe("the open asks of the run agents", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("run_asks_reads");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    async function openAsk(runId: string, analysisId: string): Promise<void> {
        const detail: RunAskDetail = { question: `Question of ${runId}?`, options: [] };
        (await withTransaction(pool, "test.runAgent", (client) => insertRunAgent(client, { runId, analysisId, userId: "u-1" })))._unsafeUnwrap();
        await pool.query(
            "UPDATE cortex_analysis_threads SET pending_ask_id = $2, pending_ask_question = $3, pending_ask_detail = $4::jsonb WHERE thread_id = $1",
            [runAgentThreadIdOf(runId), `ask-${runId}`, detail.question, JSON.stringify(detail)],
        );
    }

    async function reset(): Promise<void> {
        await pool.query("DELETE FROM cortex_analysis_threads");
        await openAsk(RUN_A, ANALYSIS_A);
        await openAsk(RUN_B, ANALYSIS_B);
    }

    const runIdsOf = (asks: readonly { runId: string }[]): string[] => asks.map((ask) => ask.runId).sort();

    it("gives only the asks of the runs of the analysis of the scope", async () => {
        await reset();

        const asks = (await openRunAsksOfRuns(pool, [RUN_A, RUN_B], { analysisId: ANALYSIS_A }))._unsafeUnwrap();

        expect(runIdsOf(asks)).toEqual([RUN_A]);
    });

    it("gives the asks over the analyses with no scope", async () => {
        await reset();

        const asks = (await openRunAsksOfRuns(pool, [RUN_A, RUN_B]))._unsafeUnwrap();

        expect(runIdsOf(asks)).toEqual([RUN_A, RUN_B]);
    });

    it("gives no ask of a run thread that is deleted, for a list of runs and for an analysis", async () => {
        await reset();
        await pool.query("UPDATE cortex_analysis_threads SET deleted_at = now() WHERE thread_id = $1", [runAgentThreadIdOf(RUN_A)]);

        const ofRuns = (await openRunAsksOfRuns(pool, [RUN_A, RUN_B]))._unsafeUnwrap();
        const ofRunsScoped = (await openRunAsksOfRuns(pool, [RUN_A], { analysisId: ANALYSIS_A }))._unsafeUnwrap();
        const ofAnalysis = (await openRunAsksOf(pool, ANALYSIS_A))._unsafeUnwrap();
        const ofOtherAnalysis = (await openRunAsksOf(pool, ANALYSIS_B))._unsafeUnwrap();

        expect(runIdsOf(ofRuns)).toEqual([RUN_B]);
        expect(ofRunsScoped).toEqual([]);
        expect(ofAnalysis).toEqual([]);
        expect(runIdsOf(ofOtherAnalysis)).toEqual([RUN_B]);
    });

    it("gives an empty list for an empty list of runs", async () => {
        await reset();

        expect((await openRunAsksOfRuns(pool, []))._unsafeUnwrap()).toEqual([]);
        expect((await openRunAsksOfRuns(pool, [], { analysisId: ANALYSIS_A }))._unsafeUnwrap()).toEqual([]);
    });
});

describe("suggest_answer", () => {
    it("takes only what the person sees on the card, because the run agent gets the same text", () => {
        const { inputSchema } = createSuggestAnswerTool({
            pool: createPool({ host: "127.0.0.1", port: "1", database: "none", user: "none", password: "none", sslMode: "disable" }),
        });
        const takes = (text: string): boolean => inputSchema.safeParse({ to: "run-3f9a1c2e", text }).success;

        expect(takes("Drop C3.\nIts library is 40 % below the median.")).toBe(true);
        expect(takes("Drop C3.\u200b")).toBe(false);
        expect(takes("Keep C3.\rDrop C3.")).toBe(false);
        expect(takes("Drop C3. \u202eevitan")).toBe(false);
        expect(takes(`Drop C3.${String.fromCodePoint(0xe0041)}`)).toBe(false);
    });
});
