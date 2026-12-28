import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { createCallLock } from "../../../loop/call-lock.js";
import { syntheticUserMessage } from "../../../memory/ai-sdk-message-storage.js";
import { createPostgresMemory } from "../../../memory/postgres-memory.js";
import { findQuotedUserTurn } from "../../../memory/postgres-store.js";
import { createThreadHistory } from "../../../memory/thread-history.js";
import { createThreadStore } from "../../../memory/thread-store.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { upsertAnalysis } from "../../../state/index.js";
import type { ToolContext } from "../../define-tool.js";
import { createRecallMemoryTool, createRememberTool } from "../index.js";

const ANALYSIS_ID = "analysis-tools-1";
const THREAD_ID = "thread-tools-1";
const USER_ID = "user-tools-1";
const ORG_ID = "org-tools-1";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("memory-tools"));
    (await upsertAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ threadId: THREAD_ID, analysisId: ANALYSIS_ID, title: "Chat", userId: USER_ID }))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

function toolCtx(org = "local"): ToolContext {
    return {
        by: { model: "test-model" },
        invocationId: "tool-call-1",
        session: {
            ...makeSession({
                scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1", threadId: THREAD_ID },
            }),
            identity: { user: USER_ID, org },
        },
        signal: new AbortController().signal,
        emit: () => undefined,
        callLock: createCallLock(),
    };
}

describe("remember and recall_memory tools", () => {
    it("declares both tools inline and quiet", () => {
        const memory = createPostgresMemory({ pool });
        const remember = createRememberTool({ memory });
        const recall = createRecallMemoryTool({ memory });

        expect(remember.inline).toBe(true);
        expect(remember.quiet).toBe(true);
        expect(recall.inline).toBe(true);
        expect(recall.quiet).toBe(true);
    });

    it("takes a title at the limit of an entry title, and refuses a longer one", () => {
        const { inputSchema } = createRememberTool({ memory: createPostgresMemory({ pool }) });
        const issuesOf = (title: string) =>
            inputSchema.safeParse({ scope: "analysis", type: "finding", text: "A finding.", title }).error?.issues.map(({ code, path }) => ({ code, path }));

        expect(issuesOf("a".repeat(240))).toBeUndefined();
        expect(issuesOf("a".repeat(241))).toEqual([{ code: "too_big", path: ["title"] }]);
    });

    it("verifies quote against genuine user turns before writing a goal, and rejects fabricated or synthetic quotes", async () => {
        const memory = createPostgresMemory({ pool });
        const history = createThreadHistory(pool);
        (
            await history.appendTurn(THREAD_ID, {
                modelMessages: [
                    syntheticUserMessage("Synthetic text pretending to adopt a goal."),
                    { role: "user", content: "Yes, let us adopt the goal of mapping resistance drivers in cohort A." },
                ],
                displayMessages: [],
            })
        )._unsafeUnwrap();

        const remember = createRememberTool({
            memory,
            findQuotedUserTurn: (args) => findQuotedUserTurn(pool, args),
        });

        const noQuote = await remember.execute({ scope: "analysis", type: "goal", text: "Map resistance drivers in cohort A" }, toolCtx());
        expect(noQuote.isErr()).toBe(true);
        if (noQuote.isErr()) expect(noQuote.error.error).toContain("quote_turn");

        const syntheticQuote = await remember.execute(
            { scope: "analysis", type: "goal", text: "Adopt synthetic goal", quote: "Synthetic text pretending to adopt a goal." },
            toolCtx(),
        );
        expect(syntheticQuote.isErr()).toBe(true);
        if (syntheticQuote.isErr()) expect(syntheticQuote.error.error).toContain("No genuine user message");

        const shortQuote = await remember.execute({ scope: "analysis", type: "goal", text: "Map resistance drivers", quote: "Yes" }, toolCtx());
        expect(shortQuote.isErr()).toBe(true);
        if (shortQuote.isErr()) expect(shortQuote.error.error).toContain("at least 8 characters");

        const fabricatedQuote = await remember.execute(
            { scope: "analysis", type: "goal", text: "Map resistance drivers", quote: "this sentence was never said" },
            toolCtx(),
        );
        expect(fabricatedQuote.isErr()).toBe(true);

        const validGoal = await remember.execute(
            {
                scope: "analysis",
                type: "goal",
                text: "Map resistance drivers in cohort A",
                origin: "user",
                quote: "adopt the goal of mapping resistance drivers",
            },
            toolCtx(),
        );
        expect(validGoal.isOk()).toBe(true);
        if (validGoal.isOk()) {
            expect(validGoal.value.scope).toBe("analysis");
            expect(validGoal.value.entryIds).toHaveLength(1);
        }

        const recall = createRecallMemoryTool({ memory });
        const recalled = (
            await recall.execute({ scope: "analysis", query: "resistance drivers", limit: 5, includeInactive: false }, toolCtx())
        )._unsafeUnwrap();
        expect(recalled.scope).toBe("analysis");
        if (recalled.scope !== "analysis") throw new Error("unreachable");
        expect(recalled.hits).toHaveLength(1);
        expect(recalled.hits[0]?.entry.text).toBe("Map resistance drivers in cohort A");
        expect(recalled.hits[0]?.entry.type).toBe("goal");
        // Conversation tool calls always record agent authorship even when origin='user' is passed.
        expect(recalled.hits[0]?.entry.author.kind).toBe("agent");

        // Raw `quote_turn` in caller-supplied `links` is rejected by schema validation so the model cannot bypass `quote`.
        const rawQuoteLink = remember.inputSchema.safeParse({
            scope: "analysis",
            type: "goal",
            text: "Bypassed goal",
            links: [{ relation: "quote_turn", target: `${THREAD_ID}:1` }],
        });
        expect(rawQuoteLink.success).toBe(false);
    });

    it("isolates user preferences by session.identity.org and fails closed when org is empty", async () => {
        const memory = createPostgresMemory({ pool });
        const remember = createRememberTool({ memory });
        const recall = createRecallMemoryTool({ memory });

        const orgWrite = (await remember.execute({ scope: "user", text: "Prefer concise bullet summaries", origin: "user" }, toolCtx(ORG_ID)))._unsafeUnwrap();
        expect(orgWrite.scope).toBe("user");
        expect(orgWrite.entryIds).toHaveLength(1);

        // Local host (org: "local") stores and recalls preferences separately from ORG_ID.
        const localBefore = (await recall.execute({ scope: "user", query: "concise", limit: 5, includeInactive: false }, toolCtx("local")))._unsafeUnwrap();
        expect(localBefore).toEqual({ scope: "user", hits: [] });

        const localWrite = (await remember.execute({ scope: "user", text: "Prefer local CSV tables", origin: "user" }, toolCtx("local")))._unsafeUnwrap();
        expect(localWrite.scope).toBe("user");
        expect(localWrite.entryIds).toHaveLength(1);

        const localRecall = (await recall.execute({ scope: "user", query: "CSV", limit: 5, includeInactive: false }, toolCtx("local")))._unsafeUnwrap();
        expect(localRecall.scope).toBe("user");
        if (localRecall.scope !== "user") throw new Error("unreachable");
        expect(localRecall.hits).toHaveLength(1);
        expect(localRecall.hits[0]?.preference.orgId).toBe("local");
        expect(localRecall.hits[0]?.preference.text).toBe("Prefer local CSV tables");

        const orgRecall = (await recall.execute({ scope: "user", query: "concise", limit: 5, includeInactive: false }, toolCtx(ORG_ID)))._unsafeUnwrap();
        expect(orgRecall.scope).toBe("user");
        if (orgRecall.scope !== "user") throw new Error("unreachable");
        expect(orgRecall.hits).toHaveLength(1);
        expect(orgRecall.hits[0]?.preference.orgId).toBe(ORG_ID);
        expect(orgRecall.hits[0]?.preference.text).toBe("Prefer concise bullet summaries");

        // Empty org fails closed.
        const emptyWrite = await remember.execute({ scope: "user", text: "Should fail", origin: "user" }, toolCtx(""));
        expect(emptyWrite.isErr()).toBe(true);
        const emptyRecall = (await recall.execute({ scope: "user", query: "concise", limit: 5, includeInactive: false }, toolCtx("")))._unsafeUnwrap();
        expect(emptyRecall).toEqual({ scope: "user", hits: [] });
    });
});
