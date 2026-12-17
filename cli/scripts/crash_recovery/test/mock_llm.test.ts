import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { ANALYSIS_COMPLETION_TOKENS, ANALYSIS_PROMPT_TOKENS, MOCK_LLM_API_KEY, startMockLlmServer } from "../mock_llm.ts";

const AUTH_HEADERS = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${MOCK_LLM_API_KEY}`,
};

describe("startMockLlmServer (rule R8)", () => {
    test("rejects wrong routes, missing auth, and invalid JSON bodies", async () => {
        const mock = startMockLlmServer();
        try {
            const wrongPath = await fetch(`${mock.baseURL}/models`, { method: "POST", headers: AUTH_HEADERS, body: "{}" });
            expect(wrongPath.status).toBe(404);

            const noAuth = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
            });
            expect(noAuth.status).toBe(401);

            const badBody = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({ notMessages: true }),
            });
            expect(badBody.status).toBe(400);
        } finally {
            mock.stop();
        }
    });

    test("accounts exact per-trial calls and tokens and fires role-scoped mid-flight kill hook exactly once", async () => {
        const mock = startMockLlmServer();
        try {
            let killHits = 0;
            const ac = new AbortController();
            mock.beginTrial({
                killOnRole: "step-a",
                killOnCallNumber: 2,
                onKillHit: () => {
                    killHits += 1;
                    ac.abort();
                },
            });

            // An unrelated role call does not consume the `step-a` role call counter.
            const other = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({ messages: [{ role: "user", content: "unrelated" }] }),
            });
            expect(other.status).toBe(200);
            expect(killHits).toBe(0);

            const res1 = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({ messages: [{ role: "user", content: "Produce a.csv" }] }),
            });
            expect(res1.status).toBe(200);
            expect(await res1.text()).toContain("write_file");
            expect(killHits).toBe(0);

            // Second `step-a` call triggers the kill hook and aborts mid-flight.
            const aborted = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                signal: ac.signal,
                body: JSON.stringify({ messages: [{ role: "user", content: "Produce a.csv" }, { role: "tool", content: "ok" }] }),
            }).catch((e: unknown) => e);
            const parsedAbort = z.object({ name: z.string() }).safeParse(aborted);
            expect(parsedAbort.success ? parsedAbort.data.name : "").toBe("AbortError");
            expect(killHits).toBe(1);

            // Third `step-a` call repeats the exact aborted message history after recovery; must count as +1 retry and NOT re-fire kill hook.
            const res3 = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({ messages: [{ role: "user", content: "Produce a.csv" }, { role: "tool", content: "ok" }] }),
            });
            expect(res3.status).toBe(200);
            expect(await res3.text()).toContain("acquire_sandbox");
            expect(killHits).toBe(1);

            const stats = mock.readTrialStats();
            expect(stats.calls).toBe(4);
            expect(stats.tokens).toBe(4 * (ANALYSIS_PROMPT_TOKENS + ANALYSIS_COMPLETION_TOKENS));
            expect(stats.repeatedCalls).toBe(1);
            expect(stats.repeatedTokens).toBe(ANALYSIS_PROMPT_TOKENS + ANALYSIS_COMPLETION_TOKENS);
            expect(stats.killHookFired).toBe(true);
            expect(stats.killedCall?.role).toBe("step-a");
            expect(stats.killedCall?.roleSeq).toBe(2);

            mock.beginTrial();
            expect(mock.readTrialStats().calls).toBe(0);
            expect(mock.readTrialStats().tokens).toBe(0);
            expect(mock.readTrialStats().repeatedCalls).toBe(0);
            expect(mock.readTrialStats().repeatedTokens).toBe(0);
            expect(mock.readTrialStats().killedCall).toBeNull();
        } finally {
            mock.stop();
        }
    });

    test("preserves OpenAI tool_calls/tool_call_id on metadata, summary, run-agent, and approval follow-ups", async () => {
        const mock = startMockLlmServer();
        try {
            mock.beginTrial();
            const metaFollowUp = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                    messages: [
                        { role: "user", content: "Produce a.csv. Your work on this step has ended. Now describe its output files." },
                        { role: "assistant", tool_calls: [{ id: "call_meta_a", type: "function", function: { name: "submit_file_metadata", arguments: "{}" } }] },
                        { role: "tool", tool_call_id: "call_meta_a", content: "ok" },
                    ],
                }),
            });
            expect(await metaFollowUp.text()).toContain("Metadata submitted.");

            const sumFollowUp = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                    messages: [
                        { role: "user", content: "Produce b.csv. Summarize the analysis you just completed." },
                        { role: "tool", tool_call_id: "call_sum_b", content: "ok" },
                    ],
                }),
            });
            expect(await sumFollowUp.text()).toContain("Summary submitted.");

            const runFollowUp = await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                    tools: [{ function: { name: "submit" } }],
                    messages: [
                        { role: "user", content: "Synthesize run" },
                        { role: "tool", tool_call_id: "call_run_submit", content: "ok" },
                    ],
                }),
            });
            expect(await runFollowUp.text()).toContain("Synthesis submitted.");

            // Approval tool call (50+15) + approval text completion (50+10) must match recorded tokens exactly.
            mock.beginTrial();
            await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                    tools: [{ function: { name: "guarded_action" } }],
                    messages: [{ role: "user", content: "standing-setup" }],
                }),
            });
            await fetch(`${mock.baseURL}/chat/completions`, {
                method: "POST",
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                    tools: [{ function: { name: "guarded_action" } }],
                    messages: [
                        { role: "user", content: "standing-setup" },
                        { role: "tool", tool_call_id: "c_stand_1", content: "ok" },
                    ],
                }),
            });
            expect(mock.readTrialStats().tokens).toBe(65 + 60);
        } finally {
            mock.stop();
        }
    });
});
