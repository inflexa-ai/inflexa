import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { captureMetrics, type MetricsCapture } from "../../__tests__/setup/metrics.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { RunSynthesis } from "../../schemas/run-synthesis.js";
import { upsertAnalysis } from "../../state/index.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { createPostgresMemory } from "../postgres-memory.js";
import { recordMemoryEntryWritten, recordMemoryFold, recordMemoryRecall, recordMemoryTurnInjectedChars } from "../metrics.js";

describe("memory OTel metrics", () => {
    let capture: MetricsCapture;

    beforeEach(() => {
        capture = captureMetrics();
    });

    afterEach(async () => {
        await capture.dispose();
    });

    it("records entries written by type and origin", async () => {
        recordMemoryEntryWritten("finding", "synthesis", 2);
        recordMemoryEntryWritten("constraint", "chat");
        recordMemoryEntryWritten("preference", "stated");

        const sums = await capture.sums("cortex.harness.memory.entries_written");
        expect(sums).toContainEqual([{ type: "finding", origin: "synthesis" }, 2]);
        expect(sums).toContainEqual([{ type: "constraint", origin: "chat" }, 1]);
        expect(sums).toContainEqual([{ type: "preference", origin: "stated" }, 1]);
    });

    it("records fold calls by result and duration", async () => {
        recordMemoryFold("model", 142);
        recordMemoryFold("fallback", 35);
        recordMemoryFold("skipped", 2);

        const calls = await capture.sums("cortex.harness.memory.fold.calls");
        expect(calls).toContainEqual([{ result: "model" }, 1]);
        expect(calls).toContainEqual([{ result: "fallback" }, 1]);
        expect(calls).toContainEqual([{ result: "skipped" }, 1]);

        const durations = await capture.histograms("cortex.harness.memory.fold.duration");
        expect(durations).toContainEqual([{ result: "model" }, { count: 1, sum: 142 }]);
        expect(durations).toContainEqual([{ result: "fallback" }, { count: 1, sum: 35 }]);
        expect(durations).toContainEqual([{ result: "skipped" }, { count: 1, sum: 2 }]);
    });

    it("records recall calls, hit counts, and turn injected chars by card/delta", async () => {
        recordMemoryRecall("analysis", 3);
        recordMemoryRecall("user", 1);
        recordMemoryTurnInjectedChars("card", 512);
        recordMemoryTurnInjectedChars("delta", 180);

        const calls = await capture.sums("cortex.harness.memory.recall.calls");
        expect(calls).toContainEqual([{ scope: "analysis" }, 1]);
        expect(calls).toContainEqual([{ scope: "user" }, 1]);

        const hits = await capture.histograms("cortex.harness.memory.recall.hits");
        expect(hits).toContainEqual([{ scope: "analysis" }, { count: 1, sum: 3 }]);
        expect(hits).toContainEqual([{ scope: "user" }, { count: 1, sum: 1 }]);

        const injected = await capture.histograms("cortex.harness.memory.turn.injected_chars");
        expect(injected).toContainEqual([{ kind: "card" }, { count: 1, sum: 512 }]);
        expect(injected).toContainEqual([{ kind: "delta" }, { count: 1, sum: 180 }]);
    });

    it("emits OTel metrics through MemoryPort write, fold, recall, and readTurn", async () => {
        const schema = await withSchema("memory-metrics");
        const pool: Pool = schema.pool;
        try {
            const analysisId = "ana-metrics-1";
            (await upsertAnalysis(pool, analysisId, null))._unsafeUnwrap();
            const session = makeSession({ user: "u1", org: "org-m", scope: { kind: "analysis", analysisId, projectId: "p1", threadId: "chat-1" } });
            const model = scriptedModel([
                reply([text(JSON.stringify({ findings: [{ k: 0, relation: "new", target: null }], open_questions: [], answered_questions: [] }))]),
            ]);
            const memory = createPostgresMemory({ pool, observer: { provider: model.provider, model: "small-1" } });

            // Write analysis constraint + user preference.
            (
                await memory.write({
                    scope: { kind: "analysis", analysisId },
                    draft: { kind: "entry", type: "constraint", text: "Use FDR < 0.01", origin: "chat" },
                    author: { kind: "agent", id: "conv", chatId: "chat-1" },
                })
            )._unsafeUnwrap();
            (
                await memory.write({
                    scope: { kind: "user", orgId: "org-m", userId: "u1" },
                    draft: { kind: "preference", text: "Use Vancouver citations", source: "stated" },
                    author: { kind: "agent", id: "conv", chatId: "chat-1" },
                })
            )._unsafeUnwrap();

            // Fold one run synthesis via model + one empty synthesis (skipped).
            const synthesis: RunSynthesis = {
                runId: "run-m1",
                findings: [
                    {
                        stepId: "S1",
                        title: "ISG15 up",
                        description: "ISG15 elevated 3-fold.",
                        verdict: "supported",
                        confidence: "high",
                        confirmation: "FDR=0.001",
                        references: [],
                        files: [],
                        deliverables: [],
                    },
                ],
                limitations: [],
            };
            (
                await memory.write({
                    scope: { kind: "analysis", analysisId },
                    draft: { kind: "run-ended", runId: "run-m1", synthesis },
                    author: { kind: "agent", id: "runner", runId: "run-m1" },
                    session,
                })
            )._unsafeUnwrap();
            (
                await memory.write({
                    scope: { kind: "analysis", analysisId },
                    draft: { kind: "run-ended", runId: "run-m2", synthesis: { runId: "run-m2", findings: [], limitations: [] } },
                    author: { kind: "agent", id: "runner", runId: "run-m2" },
                    session,
                })
            )._unsafeUnwrap();

            // Recall both scopes.
            const analysisRecall = (await memory.recall({ scope: { kind: "analysis", analysisId }, query: "ISG15" }))._unsafeUnwrap();
            expect(analysisRecall.hits.length).toBeGreaterThan(0);
            const userRecall = (await memory.recall({ scope: { kind: "user", orgId: "org-m", userId: "u1" }, query: "Vancouver" }))._unsafeUnwrap();
            expect(userRecall.hits).toHaveLength(1);

            // Read fresh card and non-fresh delta.
            const cardTurn = (
                await memory.readTurn({ orgId: "org-m", userId: "u1", analysisId, chatId: "chat-1", fresh: true, userMessage: "hi" })
            )._unsafeUnwrap();
            const cardChars = cardTurn.records[0]?.text.length ?? 0;
            expect(cardChars).toBeGreaterThan(0);
            (
                await memory.readTurn({
                    orgId: "org-m",
                    userId: "u1",
                    analysisId,
                    chatId: "chat-1",
                    fresh: false,
                    cursor: cardTurn.cursor,
                    seenEntryIds: cardTurn.records[0]?.seenEntryIds,
                    userMessage: "ISG15",
                })
            )._unsafeUnwrap();

            const written = await capture.sums("cortex.harness.memory.entries_written");
            expect(written).toContainEqual([{ type: "constraint", origin: "chat" }, 1]);
            expect(written).toContainEqual([{ type: "preference", origin: "stated" }, 1]);
            expect(written).toContainEqual([{ type: "finding", origin: "synthesis" }, 1]);

            const folds = await capture.sums("cortex.harness.memory.fold.calls");
            expect(folds).toContainEqual([{ result: "model" }, 1]);
            expect(folds).toContainEqual([{ result: "skipped" }, 1]);

            const recallCalls = await capture.sums("cortex.harness.memory.recall.calls");
            expect(recallCalls).toContainEqual([{ scope: "analysis" }, 1]);
            expect(recallCalls).toContainEqual([{ scope: "user" }, 1]);

            const injected = await capture.histograms("cortex.harness.memory.turn.injected_chars");
            expect(injected).toContainEqual([{ kind: "card" }, { count: 1, sum: cardChars }]);
            expect(injected.some(([attrs, val]) => attrs.kind === "delta" && val.count === 1)).toBe(true);
        } finally {
            await schema.drop();
        }
    });
});
