import { createHash } from "node:crypto";
import { z } from "zod";

import { sleepUntilAbort } from "../../src/lib/timer.ts";

const ChatMessageSchema = z.object({
    role: z.string(),
    content: z.json().optional(),
    tool_calls: z.json().optional(),
    tool_call_id: z.string().optional(),
});

const ChatToolSchema = z.object({
    function: z.object({ name: z.string().optional() }).optional(),
});

const ChatRequestSchema = z.object({
    messages: z.array(ChatMessageSchema),
    tools: z.array(ChatToolSchema).optional(),
});

/** Bearer API key required on loopback requests to the mock LLM server. */
export const MOCK_LLM_API_KEY = "crash-recovery-key";

/** Deterministic prompt token count emitted per mock analysis LLM call. */
export const ANALYSIS_PROMPT_TOKENS = 100;
/** Deterministic completion token count emitted per mock analysis LLM call. */
export const ANALYSIS_COMPLETION_TOKENS = 25;

/** One LLM HTTP request recorded by the parent-owned mock server. */
export type RecordedLlmCall = {
    /** 1-based sequence number within the active trial. */
    readonly seq: number;
    /** 1-based sequence number for this specific `role` within the active trial. */
    readonly roleSeq: number;
    /** Classified role of the call (`step-a`, `step-b`, `metadata`, `summary`, `run-agent`, `approval`, `other`). */
    readonly role: string;
    /** Prompt tokens reported in the SSE usage chunk. */
    readonly promptTokens: number;
    /** Completion tokens reported in the SSE usage chunk. */
    readonly completionTokens: number;
};

/** Options configuring one trial slot on {@link MockLlmServer}. */
export type MockTrialOpts = {
    /** If set, trigger `onKillHit` on this 1-based call number (scoped to `killOnRole` when provided). */
    readonly killOnCallNumber?: number;
    /** Optional role filter (`step-a`, `step-b`, etc.) scoping `killOnCallNumber`. */
    readonly killOnRole?: string;
    /** Callback invoked immediately when the targeted call arrives (typically sends `SIGKILL`). */
    readonly onKillHit?: () => void;
};

/** Per-trial call, token, and duplicate-retry totals observed by {@link MockLlmServer}. */
export type MockTrialStats = {
    /** Total HTTP requests received during the trial (across launch and recovery). */
    readonly calls: number;
    /** Total prompt + completion tokens across all calls in the trial. */
    readonly tokens: number;
    /** Exact repeated HTTP calls computed from request-identity multiplicity (count - 1 per distinct request). */
    readonly repeatedCalls: number;
    /** Exact repeated prompt + completion tokens computed from request-identity multiplicity. */
    readonly repeatedTokens: number;
    /** True when the configured kill hook fired. */
    readonly killHookFired: boolean;
    /** Exact call entry on which the kill hook fired, or `null`. */
    readonly killedCall: RecordedLlmCall | null;
};

/** Parent-owned OpenAI-compatible SSE mock LLM server that survives child `SIGKILL`. */
export type MockLlmServer = {
    /** Base URL (`http://127.0.0.1:<port>/v1`) passed to child workers. */
    readonly baseURL: string;
    /** Reset per-trial accounting and optional mid-flight kill hook before a new trial. */
    beginTrial(opts?: MockTrialOpts): void;
    /** Snapshot recorded call, token, and duplicate-retry statistics for the current trial. */
    readTrialStats(): MockTrialStats;
    /** Stop the HTTP server immediately. */
    stop(): void;
};

function sseResponse(
    id: string,
    delta: Record<string, unknown>,
    finishReason: "tool_calls" | "stop",
    promptTokens: number,
    completionTokens: number,
): Response {
    const chunks = [
        {
            id: `chatcmpl-${id}`,
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "crash-recovery-model",
            choices: [{ index: 0, delta, finish_reason: null }],
        },
        {
            id: `chatcmpl-${id}`,
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "crash-recovery-model",
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
        },
    ];
    const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

function sseToolCall(id: string, name: string, args: Record<string, unknown>, promptTokens: number, completionTokens: number): Response {
    return sseResponse(
        id,
        {
            role: "assistant",
            tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
        "tool_calls",
        promptTokens,
        completionTokens,
    );
}

function sseText(id: string, content: string, promptTokens: number, completionTokens: number): Response {
    return sseResponse(id, { role: "assistant", content }, "stop", promptTokens, completionTokens);
}

function requestFingerprint(role: string, toolNames: readonly string[], messagesJson: string): string {
    return createHash("sha256").update(role).update("\0").update(toolNames.join(",")).update("\0").update(messagesJson).digest("hex");
}

/** Start a loopback OpenAI-compatible mock LLM server for both the analysis battery and approval arm. */
export function startMockLlmServer(): MockLlmServer {
    let totalCalls = 0;
    let totalTokens = 0;
    let repeatedCalls = 0;
    let repeatedTokens = 0;
    let roleCounts = new Map<string, number>();
    let seenFingerprints = new Set<string>();
    let killTarget: number | undefined;
    let killRole: string | undefined;
    let killCallback: (() => void) | undefined;
    let killHookFired = false;
    let killedCall: RecordedLlmCall | null = null;

    const recordCall = (role: string, fingerprint: string, promptTokens: number, completionTokens: number): RecordedLlmCall => {
        totalCalls += 1;
        const callTokens = promptTokens + completionTokens;
        totalTokens += callTokens;
        if (seenFingerprints.has(fingerprint)) {
            repeatedCalls += 1;
            repeatedTokens += callTokens;
        } else {
            seenFingerprints.add(fingerprint);
        }
        const roleSeq = (roleCounts.get(role) ?? 0) + 1;
        roleCounts.set(role, roleSeq);
        return { seq: totalCalls, roleSeq, role, promptTokens, completionTokens };
    };

    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
                return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
            }
            if (req.headers.get("authorization") !== `Bearer ${MOCK_LLM_API_KEY}`) {
                return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
            }

            const rawBody: unknown = await req.json().catch(() => null);
            const parsed = ChatRequestSchema.safeParse(rawBody);
            if (!parsed.success) {
                return new Response(JSON.stringify({ error: "invalid mock chat request" }), { status: 400 });
            }

            const body = parsed.data;
            const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? "").filter((name) => name.length > 0);
            const allText = JSON.stringify(body.messages);
            const toolResults = body.messages.filter((m) => m.role === "tool").length;

            if (toolNames.includes("guarded_action")) {
                const fp = requestFingerprint("approval", toolNames, allText);
                if (toolResults > 0) {
                    recordCall("approval", fp, 50, 10);
                    return sseText("appr_done", "Completed.", 50, 10);
                }
                if (allText.includes("standing-setup")) {
                    recordCall("approval", fp, 50, 15);
                    return sseToolCall("c_stand_1", "guarded_action", { action: "run standing op 1", grantKey: "grant:standing" }, 50, 15);
                }
                if (allText.includes("pending-pause")) {
                    recordCall("approval", fp, 50, 15);
                    return sseToolCall("c_pend_1", "guarded_action", { action: "run pending op", grantKey: "grant:pending" }, 50, 15);
                }
                if (allText.includes("standing-reuse")) {
                    recordCall("approval", fp, 50, 15);
                    return sseToolCall("c_stand_2", "guarded_action", { action: "run standing op 2", grantKey: "grant:standing" }, 50, 15);
                }
                recordCall("approval", fp, 50, 10);
                return sseText("appr_other", "Done.", 50, 10);
            }

            const isSummary = allText.includes("Summarize the analysis you just completed");
            const isMetadata = allText.includes("Your work on this step has ended. Now describe its output files.") && !isSummary;
            const isRunAgent = toolNames.includes("submit") && !toolNames.includes("execute_command");
            const isStepA = allText.includes("Produce a.csv") && !isRunAgent;
            const isStepB = (allText.includes("Produce b.csv") || allText.includes("Read a.csv and produce b.csv")) && !isRunAgent;

            const role = isRunAgent ? "run-agent" : isSummary ? "summary" : isMetadata ? "metadata" : isStepB ? "step-b" : isStepA ? "step-a" : "other";
            const fp = requestFingerprint(role, toolNames, allText);
            const recorded = recordCall(role, fp, ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);

            const hitTarget =
                killTarget !== undefined &&
                !killHookFired &&
                (killRole !== undefined ? role === killRole && recorded.roleSeq === killTarget : recorded.seq === killTarget);
            if (hitTarget) {
                killHookFired = true;
                killedCall = recorded;
                killCallback?.();
                // Hold the response open until the killed child's socket drops so the model step never checkpoints.
                await sleepUntilAbort(5_000, req.signal);
                return new Response(null, { status: 499 });
            }

            if (isRunAgent) {
                if (!allText.includes("call_run_submit")) {
                    return sseToolCall(
                        "call_run_submit",
                        "submit",
                        {
                            synthesis: {
                                overview: "Two-step analysis completed cleanly.",
                                conclusions: "Step A generated differential expression values and Step B classified gene directionality.",
                                findings: [],
                                themes: [],
                                limitations: ["Synthetic verification dataset."],
                                keyReferences: [],
                            },
                        },
                        ANALYSIS_PROMPT_TOKENS,
                        ANALYSIS_COMPLETION_TOKENS,
                    );
                }
                return sseText("run_done", "Synthesis submitted.", ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
            }
            if (isSummary) {
                const step = isStepB ? "b" : "a";
                if (!allText.includes(`call_sum_${step}`)) {
                    return sseToolCall(
                        `call_sum_${step}`,
                        "submit",
                        { summary: `# Step ${step.toUpperCase()} Summary\n\nProduced \`work/output/${step}.csv\` deterministically.` },
                        ANALYSIS_PROMPT_TOKENS,
                        ANALYSIS_COMPLETION_TOKENS,
                    );
                }
                return sseText("sum_done", "Summary submitted.", ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
            }
            if (isMetadata) {
                const step = isStepB ? "b" : "a";
                if (!allText.includes(`call_meta_${step}`)) {
                    return sseToolCall(
                        `call_meta_${step}`,
                        "submit_file_metadata",
                        {
                            files: [
                                { path: `scripts/step_${step}.py`, dataType: "analysis script", format: "py", description: `Script ${step}` },
                                { path: `output/${step}.csv`, dataType: "results table", format: "csv", description: `Output ${step}` },
                            ],
                        },
                        ANALYSIS_PROMPT_TOKENS,
                        ANALYSIS_COMPLETION_TOKENS,
                    );
                }
                return sseText("meta_done", "Metadata submitted.", ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
            }
            if (isStepA) {
                if (toolResults === 0) {
                    return sseToolCall("call_a_write", "write_file", { path: "scripts/step_a.py", content: "print('step a')\n" }, ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
                }
                if (toolResults === 1) {
                    return sseToolCall("call_a_acq", "acquire_sandbox", { cpu: 1, memoryGb: 1 }, ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
                }
                if (toolResults === 2) {
                    return sseToolCall("call_a_exec", "execute_command", { command: ["python3", "scripts/step_a.py"] }, ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
                }
                return sseText("a_done", "Step A finished.", ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
            }
            if (isStepB) {
                if (toolResults === 0) {
                    return sseToolCall("call_b_write", "write_file", { path: "scripts/step_b.py", content: "print('step b')\n" }, ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
                }
                if (toolResults === 1) {
                    return sseToolCall("call_b_acq", "acquire_sandbox", { cpu: 1, memoryGb: 1 }, ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
                }
                if (toolResults === 2) {
                    return sseToolCall("call_b_exec", "execute_command", { command: ["python3", "scripts/step_b.py"] }, ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
                }
                return sseText("b_done", "Step B finished.", ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
            }
            return sseText("fallback", "Done.", ANALYSIS_PROMPT_TOKENS, ANALYSIS_COMPLETION_TOKENS);
        },
    });

    return {
        baseURL: `http://127.0.0.1:${String(server.port)}/v1`,
        beginTrial(opts) {
            totalCalls = 0;
            totalTokens = 0;
            repeatedCalls = 0;
            repeatedTokens = 0;
            roleCounts = new Map();
            seenFingerprints = new Set();
            killTarget = opts?.killOnCallNumber;
            killRole = opts?.killOnRole;
            killCallback = opts?.onKillHit;
            killHookFired = false;
            killedCall = null;
        },
        readTrialStats() {
            return { calls: totalCalls, tokens: totalTokens, repeatedCalls, repeatedTokens, killHookFired, killedCall };
        },
        stop() {
            void server.stop(true);
        },
    };
}
