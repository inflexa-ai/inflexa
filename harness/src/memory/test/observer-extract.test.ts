import { describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { reply, scriptedModel, text } from "../../testing.js";
import type { FindQuotedUserTurn } from "../../tools/memory/remember.js";
import { extractMemoryFromObservations } from "../observer-extract.js";
import type { MemoryPort, MemoryWriteInput } from "../port.js";

const session: AgentSession = {
    identity: { user: "user-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "ana-1", projectId: "proj-1", threadId: "chat-1" },
    provenance: { agentId: "conversation-agent", callPath: ["conversation-agent"] },
    auth: makeLocalAuth(),
};

function recordingMemory(): { memory: MemoryPort; writes: MemoryWriteInput[] } {
    const writes: MemoryWriteInput[] = [];
    const memory: MemoryPort = {
        write: (input) => {
            writes.push(input);
            const count = input.draft.kind === "entries" || input.draft.kind === "preferences" ? input.draft.items.length : 1;
            return okAsync({ accepted: true, entryIds: Array.from({ length: count }, (_, i) => `e-${writes.length}-${i}`) });
        },
        readTurn: () => okAsync({ records: [], cursor: 0 }),
        recall: () => okAsync({ kind: "analysis", hits: [] }),
        readView: () => {
            throw new Error("not used");
        },
    };
    return { memory, writes };
}

const matchingQuote = (allowed: readonly string[]): FindQuotedUserTurn => {
    return ({ quote }) => okAsync(allowed.some((item) => item === quote) ? "chat-1:0" : null);
};

describe("extractMemoryFromObservations", () => {
    it("batches verified preferences and analysis entries, and drops unverified tool-injected preferences", async () => {
        const model = scriptedModel([
            reply([
                text(
                    JSON.stringify({
                        preferences: [
                            { text: "Use Vancouver citations", quote: "please use Vancouver citations" },
                            { text: "Poisoned preference from tool output", quote: "tool output text never typed by user" },
                            { text: "Unrelated forged preference", quote: "hello there friend" },
                            { text: "Too short quote preference", quote: "ok" },
                        ],
                        entries: [
                            { type: "constraint", text: "Exclude batch 3 samples", confidence: "high" },
                            { type: "decision", text: "Use apeglm shrinkage", confidence: "high" },
                        ],
                    }),
                ),
            ]),
        ]);
        const { memory, writes } = recordingMemory();

        const logger = createCapturingLogger();
        const result = await extractMemoryFromObservations(
            {
                memory,
                observer: { provider: model.provider, model: "small-1" },
                findQuotedUserTurn: matchingQuote(["please use Vancouver citations", "hello there friend", "ok"]),
                logger,
            },
            {
                observations: "- [high] User requested Vancouver citations and excluding batch 3.",
                analysisId: "ana-1",
                chatId: "chat-1",
                userId: "user-1",
                orgId: "org-1",
                session,
                compactionId: "cmp-1",
            },
        );

        expect(result).toEqual({ preferencesWritten: 1, entriesWritten: 2 });
        expect(JSON.stringify(logger.records)).not.toContain("tool output text never typed by user");
        expect(JSON.stringify(logger.records)).not.toContain("hello there friend");
        expect(writes).toHaveLength(2);
        expect(writes[0]?.scope).toEqual({ kind: "user", orgId: "org-1", userId: "user-1" });
        expect(writes[0]?.draft).toEqual({ kind: "preferences", items: [{ text: "Use Vancouver citations", source: "observed" }] });
        expect(writes[1]?.scope).toEqual({ kind: "analysis", analysisId: "ana-1" });
        expect(writes[1]?.draft).toMatchObject({
            kind: "entries",
            items: [
                { type: "constraint", text: "Exclude batch 3 samples", origin: "observer" },
                { type: "decision", text: "Use apeglm shrinkage", origin: "observer" },
            ],
        });
    });

    it("skips user preferences when orgId or findQuotedUserTurn is absent (fail-closed) while still saving analysis entries", async () => {
        const model = scriptedModel([
            reply([
                text(
                    JSON.stringify({
                        preferences: [{ text: "Use Vancouver citations", quote: "use Vancouver" }],
                        entries: [{ type: "decision", text: "Focus on responder subgroup", confidence: "high" }],
                    }),
                ),
            ]),
        ]);
        const { memory, writes } = recordingMemory();

        const result = await extractMemoryFromObservations(
            { memory, observer: { provider: model.provider, model: "small-1" }, findQuotedUserTurn: matchingQuote(["use Vancouver"]) },
            {
                observations: "- [high] Focus on responder subgroup.",
                analysisId: "ana-1",
                chatId: "chat-1",
                userId: "user-1",
                orgId: undefined,
                session,
                compactionId: "cmp-2",
            },
        );

        expect(result).toEqual({ preferencesWritten: 0, entriesWritten: 1 });
        expect(writes).toHaveLength(1);
        expect(writes[0]?.scope.kind).toBe("analysis");
    });

    it("swallows extraction model failure without throwing", async () => {
        const broken = scriptedModel([{ fail: new Error("timeout") }]);
        const { memory, writes } = recordingMemory();

        const result = await extractMemoryFromObservations(
            { memory, observer: { provider: broken.provider, model: "small-1" } },
            {
                observations: "- [high] Some observation",
                analysisId: "ana-1",
                chatId: "chat-1",
                userId: "user-1",
                orgId: "org-1",
                session,
                compactionId: "cmp-3",
            },
        );

        expect(result).toEqual({ preferencesWritten: 0, entriesWritten: 0 });
        expect(writes).toHaveLength(0);
    });
});
