import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { contextRecordsFor } from "../../app/message-assembly.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { insertRun, upsertAnalysis } from "../../state/index.js";
import { upsertStepOutputs, type OutputOf } from "../../state/outputs.js";
import { reply, scriptedModel, text } from "../../testing.js";
import { syntheticUserMessage } from "../ai-sdk-message-storage.js";
import { createAnalysisPurge } from "../../state/purge-analysis.js";
import { deriveEntries } from "../derive.js";
import { appendAnalysisEntries, findQuotedUserTurn, loadAnalysisEntries, type NewAnalysisEntryRow } from "../postgres-store.js";
import type { MemoryEntryWithState, MemoryPort, MemoryWriteInput } from "../port.js";
import { createPostgresMemory } from "../postgres-memory.js";
import { MEMORY_DELTA_MAX_CHARS } from "../render.js";
import { createThreadHistory } from "../thread-history.js";
import { createThreadStore } from "../thread-store.js";
import type { RunSynthesis } from "../../schemas/run-synthesis.js";

const ANALYSIS_A = "analysis-mem-a";
const ANALYSIS_B = "analysis-mem-b";
const USER_1 = "user-1";
const USER_2 = "user-2";
const ORG_A = "org-a";
const ORG_B = "org-b";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("memory-postgres"));
    (await upsertAnalysis(pool, ANALYSIS_A))._unsafeUnwrap();
    (await upsertAnalysis(pool, ANALYSIS_B))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

async function seedUserMessage(analysisId: string, threadId: string, content: string, synthetic = false): Promise<string> {
    const threads = createThreadStore(pool);
    (await threads.createThread({ threadId, analysisId, title: "Test", userId: USER_1 }))._unsafeUnwrap();
    const history = createThreadHistory(pool);
    const msg = synthetic ? syntheticUserMessage(content) : { role: "user" as const, content };
    (await history.appendTurn(threadId, { modelMessages: [msg], displayMessages: [] }))._unsafeUnwrap();
    const latest = (await history.latestSeq(threadId))._unsafeUnwrap();
    if (latest === null) throw new Error("expected message seq");
    return `${threadId}:${latest}`;
}

async function seedRun(analysisId: string, runId: string): Promise<void> {
    (
        await insertRun(pool, {
            runId,
            analysisId,
            workflowName: "executeAnalysis",
            userId: USER_1,
        })
    )._unsafeUnwrap();
}

function outputItem(path: string, runId: string): OutputOf<"step"> {
    const origin = {
        by: "step",
        runId,
        stepId: "s1",
        stepTitle: "Step",
        role: "output",
        hash: "sha256:h",
        artifactType: "output",
        template: null,
        linkTarget: null,
    } as const;
    return { path, sizeBytes: 1, format: null, columns: null, kind: "file", origin };
}

async function seedFiles(analysisId: string, runId: string, paths: readonly string[]): Promise<void> {
    const owner = { kind: "analysis", analysisId, projectId: "proj-test" } as const;
    (
        await upsertStepOutputs(
            pool,
            owner,
            paths.map((path) => outputItem(path, runId)),
        )
    )._unsafeUnwrap();
}

describe("createPostgresMemory", () => {
    it("enforces verified quote_turn on goal writes across missing, fabricated, synthetic, and cross-analysis targets", async () => {
        const memory = createPostgresMemory({ pool });
        const validQuote = await seedUserMessage(ANALYSIS_A, "thread-a", "Let us adopt the goal of mapping resistance drivers.");
        const syntheticQuote = await seedUserMessage(ANALYSIS_A, "thread-a-syn", "Synthetic goal adoption", true);
        const foreignQuote = await seedUserMessage(ANALYSIS_B, "thread-b", "Foreign analysis goal");

        const missing = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "goal", text: "Map resistance drivers" },
                author: { kind: "agent", id: "conversation-agent", chatId: "thread-a" },
            })
        )._unsafeUnwrap();
        expect(missing).toMatchObject({ accepted: false, code: "goal_requires_quote_turn" });

        for (const badTarget of ["thread-a:9999", "not-a-quote", syntheticQuote, foreignQuote]) {
            const rejected = (
                await memory.write({
                    scope: { kind: "analysis", analysisId: ANALYSIS_A },
                    draft: {
                        kind: "entry",
                        type: "goal",
                        text: "Map resistance drivers",
                        links: [{ relation: "quote_turn", target: badTarget }],
                    },
                    author: { kind: "agent", id: "conversation-agent", chatId: "thread-a" },
                })
            )._unsafeUnwrap();
            expect(rejected).toMatchObject({ accepted: false, code: "invalid_quote_turn" });
        }

        const accepted = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "goal",
                    text: "Map resistance drivers",
                    links: [{ relation: "quote_turn", target: validQuote }],
                },
                author: { kind: "person", id: USER_1, chatId: "thread-a" },
            })
        )._unsafeUnwrap();
        expect(accepted).toMatchObject({ accepted: true });
        if (!accepted.accepted) throw new Error("expected accepted");
        expect(accepted.entryIds).toHaveLength(1);
    });

    it("validates link targets, validates chat from_run ids, and replays callKey writes idempotently", async () => {
        const memory = createPostgresMemory({ pool });
        await seedRun(ANALYSIS_A, "run-valid-1");

        const badLink = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "decision",
                    text: "Supersede ghost",
                    links: [{ relation: "supersedes", target: "mem_nonexistent" }],
                },
                author: { kind: "agent", id: "conversation-agent" },
            })
        )._unsafeUnwrap();
        expect(badLink).toMatchObject({ accepted: false, code: "unknown_link_target" });

        const badRun = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "finding",
                    text: "Invented run finding",
                    links: [{ relation: "from_run", target: "run-does-not-exist" }],
                },
                author: { kind: "agent", id: "conversation-agent" },
            })
        )._unsafeUnwrap();
        expect(badRun).toMatchObject({ accepted: false, code: "unknown_run" });

        const first = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "finding",
                    text: "BRCA1 upregulated 3.2-fold",
                    confidence: "high",
                    links: [{ relation: "from_run", target: "run-valid-1" }],
                },
                author: { kind: "agent", id: "conversation-agent", chatId: "chat-1" },
                callKey: "step-call-1",
            })
        )._unsafeUnwrap();
        const replay = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "finding",
                    text: "BRCA1 upregulated 3.2-fold",
                    confidence: "high",
                    links: [{ relation: "from_run", target: "run-valid-1" }],
                },
                author: { kind: "agent", id: "conversation-agent", chatId: "chat-1" },
                callKey: "step-call-1",
            })
        )._unsafeUnwrap();

        expect(first).toMatchObject({ accepted: true });
        expect(replay).toEqual(first);

        const recalled = (await memory.recall({ scope: { kind: "analysis", analysisId: ANALYSIS_A }, query: "BRCA1" }))._unsafeUnwrap();
        expect(recalled.kind).toBe("analysis");
        if (recalled.kind !== "analysis") throw new Error("unreachable");
        expect(recalled.hits).toHaveLength(1);
    });

    it("strictly isolates user preferences by (orgId, userId) and refuses cross-viewer about-me reads", async () => {
        const memory = createPostgresMemory({ pool });

        const missingOrg = (
            await memory.write({
                scope: { kind: "user", orgId: "   ", userId: USER_1 },
                draft: { kind: "preference", text: "Use Vancouver citations", source: "stated" },
                author: { kind: "person", id: USER_1 },
            })
        )._unsafeUnwrap();
        expect(missingOrg).toMatchObject({ accepted: false, code: "org_required" });

        const prefA = (
            await memory.write({
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                draft: { kind: "preference", text: "Use Vancouver citations", source: "stated" },
                author: { kind: "person", id: USER_1 },
            })
        )._unsafeUnwrap();
        expect(prefA.accepted).toBe(true);
        if (!prefA.accepted) throw new Error("unreachable");

        // Deduplicates case-insensitive identical active preference.
        const dupA = (
            await memory.write({
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                draft: { kind: "preference", text: "  use vancouver citations ", source: "observed" },
                author: { kind: "agent", id: "observer" },
            })
        )._unsafeUnwrap();
        expect(dupA).toEqual(prefA);

        (
            await memory.write({
                scope: { kind: "user", orgId: ORG_B, userId: USER_1 },
                draft: { kind: "preference", text: "Use APA citations", source: "stated" },
                author: { kind: "person", id: USER_1 },
            })
        )._unsafeUnwrap();

        // Org A readTurn sees Org A preference only, never Org B.
        const turnA = (
            await memory.readTurn({
                orgId: ORG_A,
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                fresh: true,
                userMessage: "",
            })
        )._unsafeUnwrap();
        expect(turnA.records[0]?.text).toContain("Use Vancouver citations");
        expect(turnA.records[0]?.text).not.toContain("Use APA citations");

        // Unbound orgId on readTurn omits preferences (fail-closed).
        const turnNoOrg = (
            await memory.readTurn({
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                fresh: true,
                userMessage: "",
            })
        )._unsafeUnwrap();
        expect(turnNoOrg.records[0]?.text).not.toContain("Use Vancouver citations");
        expect(turnNoOrg.records[0]?.text).not.toContain("Use APA citations");

        // about-me succeeds for matching viewer and refuses mismatched user or org.
        const ownView = (
            await memory.readView({
                view: "about-me",
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                viewer: { orgId: ORG_A, userId: USER_1 },
                limit: 50,
            })
        )._unsafeUnwrap();
        expect(ownView.preferences.map((p) => p.text)).toEqual(["Use Vancouver citations"]);

        const wrongUser = (
            await memory.readView({
                view: "about-me",
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                viewer: { orgId: ORG_A, userId: USER_2 },
                limit: 50,
            })
        )._unsafeUnwrapErr();
        expect(wrongUser.type).toBe("memory_access_denied");

        const wrongOrg = (
            await memory.readView({
                view: "about-me",
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                viewer: { orgId: ORG_B, userId: USER_1 },
                limit: 50,
            })
        )._unsafeUnwrapErr();
        expect(wrongOrg.type).toBe("memory_access_denied");

        // Superseding retires the earlier preference.
        const prefAId = prefA.entryIds[0];
        if (prefAId === undefined) throw new Error("missing pref id");
        (
            await memory.write({
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                draft: { kind: "preference", text: "Use Nature citations", source: "stated", supersedes: prefAId },
                author: { kind: "person", id: USER_1 },
            })
        )._unsafeUnwrap();

        const updatedView = (
            await memory.readView({
                view: "about-me",
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                viewer: { orgId: ORG_A, userId: USER_1 },
                limit: 50,
            })
        )._unsafeUnwrap();
        expect(updatedView.preferences.map((p) => p.text)).toEqual(["Use Nature citations"]);
    });

    it("delivers fresh card without findings, omits same-chat writes on deltas, and budgets overflow deltas", async () => {
        const memory = createPostgresMemory({ pool });
        const quote = await seedUserMessage(ANALYSIS_A, "chat-1", "Adopt the pilot manuscript goal.");
        await seedRun(ANALYSIS_A, "run-1");

        const g1 = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "goal", text: "Explore RNA-seq", links: [{ relation: "quote_turn", target: quote }] },
                author: { kind: "person", id: USER_1, chatId: "chat-1" },
            })
        )._unsafeUnwrap();
        if (!g1.accepted || g1.entryIds[0] === undefined) throw new Error("goal failed");

        (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "goal",
                    text: "Publish pilot manuscript",
                    links: [
                        { relation: "quote_turn", target: quote },
                        { relation: "refines", target: g1.entryIds[0] },
                    ],
                },
                author: { kind: "person", id: USER_1, chatId: "chat-1" },
            })
        )._unsafeUnwrap();

        (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "constraint", text: "Exclude batch 3" },
                author: { kind: "person", id: USER_1, chatId: "chat-1" },
            })
        )._unsafeUnwrap();

        (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "finding",
                    text: "TP53 mutation correlates with resistance",
                    confidence: "high",
                    links: [{ relation: "from_run", target: "run-1" }],
                },
                author: { kind: "agent", id: "run-agent", runId: "run-1" },
            })
        )._unsafeUnwrap();

        // Fresh turn card: goal chain + constraint, never findings unless recalled.
        const fresh = (
            await memory.readTurn({
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                fresh: true,
                userMessage: "hello",
            })
        )._unsafeUnwrap();
        expect(fresh.records).toHaveLength(1);
        const card = fresh.records[0];
        if (card === undefined) throw new Error("missing card");
        expect(card.kind).toBe("memory-card");
        expect(card.text).toContain("Explore RNA-seq — now: Publish pilot manuscript");
        expect(card.text).toContain("Exclude batch 3");
        expect(card.text).not.toContain("TP53 mutation");

        // Same-chat write produces no delta on the next turn in chat-1.
        (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "decision", text: "Use apeglm shrinkage" },
                author: { kind: "agent", id: "conversation-agent", chatId: "chat-1" },
            })
        )._unsafeUnwrap();

        const sameChat = (
            await memory.readTurn({
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                cursor: card.cursor,
                seenEntryIds: card.seenEntryIds,
                fresh: false,
                userMessage: "proceed with plotting",
            })
        )._unsafeUnwrap();
        expect(sameChat.records).toEqual([]);

        // Relevant user message recalls the older TP53 finding once, then seenEntryIds suppresses re-delivery.
        const recalledTurn = (
            await memory.readTurn({
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                cursor: card.cursor,
                seenEntryIds: card.seenEntryIds,
                fresh: false,
                userMessage: "What did we find about TP53 mutation resistance?",
            })
        )._unsafeUnwrap();
        expect(recalledTurn.records).toHaveLength(1);
        expect(recalledTurn.records[0]?.kind).toBe("memory-delta");
        expect(recalledTurn.records[0]?.text).toContain("TP53 mutation");

        const seenAfterRecall = [...card.seenEntryIds, ...(recalledTurn.records[0]?.seenEntryIds ?? [])];
        const repeatTurn = (
            await memory.readTurn({
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                cursor: recalledTurn.cursor,
                seenEntryIds: seenAfterRecall,
                fresh: false,
                userMessage: "Tell me again about TP53 mutation resistance",
            })
        )._unsafeUnwrap();
        expect(repeatTurn.records).toEqual([]);

        // Many external writes overflow one delta budget and advance cursor incrementally.
        for (let i = 0; i < 35; i += 1) {
            (
                await memory.write({
                    scope: { kind: "analysis", analysisId: ANALYSIS_A },
                    draft: {
                        kind: "entry",
                        type: "finding",
                        text: `External pathway ${i} enriched with FDR 0.001 across tumor cohort ${"z".repeat(160)}`,
                        confidence: "high",
                    },
                    author: { kind: "agent", id: "run-agent", runId: "run-1" },
                })
            )._unsafeUnwrap();
        }
        const delta1 = (
            await memory.readTurn({
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                cursor: recalledTurn.cursor,
                seenEntryIds: seenAfterRecall,
                fresh: false,
                userMessage: "ok",
            })
        )._unsafeUnwrap();
        expect(delta1.records).toHaveLength(1);
        expect((delta1.records[0]?.text.length ?? 0) <= MEMORY_DELTA_MAX_CHARS).toBe(true);
        expect(delta1.cursor).toBeGreaterThan(recalledTurn.cursor);

        const delta2 = (
            await memory.readTurn({
                userId: USER_1,
                analysisId: ANALYSIS_A,
                chatId: "chat-1",
                cursor: delta1.cursor,
                seenEntryIds: [...seenAfterRecall, ...(delta1.records[0]?.seenEntryIds ?? [])],
                fresh: false,
                userMessage: "ok",
            })
        )._unsafeUnwrap();
        expect(delta2.records).toHaveLength(1);
        expect(delta2.cursor).toBeGreaterThan(delta1.cursor);
    });

    it("ranks recall via pgvector embeddings when EmbeddingProvider is wired", async () => {
        const embedding: EmbeddingProvider = {
            dimensions: 3,
            embed: (texts) =>
                okAsync(
                    texts.map((item) => {
                        const lower = item.toLowerCase();
                        if (lower.includes("mitochondr") || lower.includes("oxphos")) return [1, 0, 0];
                        if (lower.includes("chromatin") || lower.includes("atac")) return [0, 1, 0];
                        return [0, 0, 1];
                    }),
                ),
        };
        const memory = createPostgresMemory({ pool, embedding });
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: "t1" } });

        (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "finding", text: "Mitochondrial respiration is elevated in cluster 4", confidence: "high" },
                author: { kind: "agent", id: "run-agent" },
                session,
            })
        )._unsafeUnwrap();
        (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "finding", text: "Chromatin accessibility opens near MYC enhancer", confidence: "high" },
                author: { kind: "agent", id: "run-agent" },
                session,
            })
        )._unsafeUnwrap();

        // Query uses synonym "OXPHOS" with zero lexical overlap against "Mitochondrial respiration".
        const recalled = (
            await memory.recall({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                query: "OXPHOS activity",
                limit: 2,
                session,
            })
        )._unsafeUnwrap();

        expect(recalled.kind).toBe("analysis");
        if (recalled.kind !== "analysis") throw new Error("unreachable");
        expect(recalled.hits[0]?.entry.text).toContain("Mitochondrial respiration");
        expect(recalled.hits[0]?.score).toBeGreaterThan(0.9);
    });

    it("folds the synthesis of a run into analysis memory, keeps automatic refutes contested, and stays idempotent", async () => {
        await seedRun(ANALYSIS_A, "run-fold-1");
        await seedRun(ANALYSIS_A, "run-fold-2");
        await seedFiles(ANALYSIS_A, "run-fold-1", ["runs/run-fold-1/T1S1/output/gsea.tsv", "runs/run-fold-1/T1S1/output/kras_enrichment.png"]);
        await seedFiles(ANALYSIS_A, "run-fold-2", ["runs/run-fold-2/T1S1/output/de_batch_adjusted.tsv", "runs/run-fold-2/T1S1/output/batch_pca.png"]);

        const synthesis1: RunSynthesis = {
            runId: "run-fold-1",
            findings: [
                {
                    title: "KRAS pathway active",
                    description: "KRAS downstream genes are upregulated in responders.",
                    verdict: "supported",
                    confidence: "medium",
                    confirmation: "GSEA NES=1.9, FDR=0.03 in discovery cohort",
                    stepId: "T1S1",
                    references: [{ pmid: "31501552", citation: "Doe 2019", concordance: "supports" }],
                    files: ["runs/run-fold-1/T1S1/output/gsea.tsv"],
                    deliverables: ["runs/run-fold-1/T1S1/output/kras_enrichment.png"],
                },
            ],
            limitations: ["Small sample size (n=8)"],
        };

        const memory1 = createPostgresMemory({
            pool,
        });

        const firstFold = (
            await memory1.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "run-ended", runId: "run-fold-1", synthesis: synthesis1 },
                author: { kind: "agent", id: "run-agent", runId: "run-fold-1" },
                callKey: "run-fold:run-fold-1",
            })
        )._unsafeUnwrap();
        expect(firstFold.accepted).toBe(true);
        if (!firstFold.accepted || firstFold.entryIds[0] === undefined) throw new Error("expected folded entries");
        const firstFindingId = firstFold.entryIds[0];

        // Replaying the same run-ended fold callKey writes nothing new.
        const replayFold = (
            await memory1.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "run-ended", runId: "run-fold-1", synthesis: synthesis1 },
                author: { kind: "agent", id: "run-agent", runId: "run-fold-1" },
                callKey: "run-fold:run-fold-1",
            })
        )._unsafeUnwrap();
        expect(replayFold).toEqual(firstFold);

        // Second run refutes the first finding via observer fold -> marks it contested (NOT refuted).
        const synthesis2: RunSynthesis = {
            runId: "run-fold-2",
            findings: [
                {
                    title: "KRAS signal disappears after batch adjustment",
                    description: "Batch-adjusted DE shows no KRAS enrichment (FDR=0.72).",
                    verdict: "not_supported",
                    confidence: "high",
                    confirmation: "Batch-adjusted limma FDR=0.72",
                    stepId: "T1S1",
                    references: [],
                    files: ["runs/run-fold-2/T1S1/output/de_batch_adjusted.tsv"],
                    deliverables: ["runs/run-fold-2/T1S1/output/batch_pca.png"],
                },
            ],
            limitations: [],
        };
        const foldObserver = scriptedModel([
            reply([
                text(
                    JSON.stringify({
                        findings: [{ k: 0, relation: "refutes", target: firstFindingId, supports: [], answers: [], serves_goal: null }],
                        open_questions: [{ text: "Which batch covariate explains the KRAS shift?" }],
                        answered_questions: [],
                    }),
                ),
            ]),
        ]);
        const memory2 = createPostgresMemory({
            pool,
            observer: { provider: foldObserver.provider, model: "small-test" },
        });
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: "t1" } });

        (
            await memory2.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "run-ended", runId: "run-fold-2", synthesis: synthesis2 },
                author: { kind: "agent", id: "run-agent", runId: "run-fold-2" },
                callKey: "run-fold:run-fold-2",
                session,
            })
        )._unsafeUnwrap();

        const evidence = (
            await memory2.readView({
                view: "evidence",
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                viewer: { userId: USER_1 },
            })
        )._unsafeUnwrap();
        expect(evidence.contestedPairs).toHaveLength(1);
        expect(evidence.contestedPairs[0]?.target.id).toBe(firstFindingId);
        expect(evidence.contestedPairs[0]?.target.state).toBe("contested");
        expect(evidence.openQuestions.map((q) => q.text)).toContain("Which batch covariate explains the KRAS shift?");
        expect(evidence.contestedPairs[0]?.challengers[0]?.verdict).toBe("not_supported");
        expect(evidence.confirmedFindings.some((f) => f.title === "KRAS signal disappears after batch adjustment")).toBe(false);

        const catchingUp = (
            await memory2.readView({
                view: "catching-up",
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                viewer: { userId: USER_1 },
            })
        )._unsafeUnwrap();
        expect(catchingUp.runCount).toBe(2);
        expect(catchingUp.confirmedCount).toBe(0);
        expect(catchingUp.openQuestionCount).toBe(1);
        expect(catchingUp.latestConfirmed).toBeNull();

        // Replaying run-fold-2 with the same callKey short-circuits BEFORE invoking the observer LLM again.
        const callsBeforeReplay = foldObserver.calls.length;
        const replayFold2 = (
            await memory2.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "run-ended", runId: "run-fold-2", synthesis: synthesis2 },
                author: { kind: "agent", id: "run-agent", runId: "run-fold-2" },
                callKey: "run-fold:run-fold-2",
                session,
            })
        )._unsafeUnwrap();
        expect(replayFold2.accepted).toBe(true);
        expect(foldObserver.calls.length).toBe(callsBeforeReplay);
    });

    it("batches the writes of a fold atomically, and enforces blank viewer refusal", async () => {
        await seedFiles(ANALYSIS_A, "run-inline-1", ["runs/run-inline-1/T1S1/output/fgsea.tsv", "runs/run-inline-1/T1S1/output/myc_plot.png"]);
        const memory = createPostgresMemory({ pool });
        const inlineFold = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "run-ended",
                    runId: "run-inline-1",
                    synthesis: {
                        runId: "run-inline-1",
                        findings: [
                            {
                                title: "MYC targets enriched",
                                description: "MYC Hallmark set enriched (NES 2.3, FDR 0.001).",
                                verdict: "supported",
                                confidence: "high",
                                confirmation: "fgsea NES=2.3, FDR=0.001",
                                stepId: "T1S1",
                                references: [{ pmid: "12345678", citation: "Smith 2020", concordance: "supports" }],
                                files: ["runs/run-inline-1/T1S1/output/fgsea.tsv"],
                                deliverables: ["runs/run-inline-1/T1S1/output/myc_plot.png"],
                            },
                        ],
                        limitations: [],
                    },
                },
                author: { kind: "agent", id: "run-agent", runId: "run-inline-1" },
                callKey: "run-fold:run-inline-1",
            })
        )._unsafeUnwrap();
        expect(inlineFold.accepted).toBe(true);
        const evidence = (
            await memory.readView({ view: "evidence", scope: { kind: "analysis", analysisId: ANALYSIS_A }, viewer: { userId: USER_1 } })
        )._unsafeUnwrap();
        const myc = evidence.confirmedFindings.find((f) => f.title === "MYC targets enriched");
        expect(myc?.verdict).toBe("supported");
        expect(myc?.links).toContainEqual({ relation: "cites", target: "pmid:12345678" });
        expect(myc?.links).toContainEqual({ relation: "file", target: "runs/run-inline-1/T1S1/output/fgsea.tsv" });
        expect(myc?.links).toContainEqual({ relation: "deliverable", target: "runs/run-inline-1/T1S1/output/myc_plot.png" });

        // Batch preferences: bad target rolls back the whole batch atomically; valid batch writes and replays idempotently.
        const rejectedBatch = (
            await memory.write({
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                draft: {
                    kind: "preferences",
                    items: [
                        { text: "Prefer volcano plots with gene labels", source: "observed" },
                        { text: "Drop unknown", source: "observed", drops: "pref_does_not_exist" },
                    ],
                },
                author: { kind: "agent", id: "observer" },
            })
        )._unsafeUnwrap();
        expect(rejectedBatch).toMatchObject({ accepted: false, code: "unknown_link_target" });
        const afterReject = (
            await memory.readView({
                view: "about-me",
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                viewer: { orgId: ORG_A, userId: USER_1 },
                limit: 50,
            })
        )._unsafeUnwrap();
        expect(afterReject.preferences).toEqual([]);

        const prefBatch = (
            await memory.write({
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                draft: {
                    kind: "preferences",
                    items: [
                        { text: "Prefer volcano plots with gene labels", source: "observed" },
                        { text: "Prefer volcano plots with gene labels", source: "observed" },
                        { text: "Report confidence intervals alongside p-values", source: "observed" },
                    ],
                },
                author: { kind: "agent", id: "observer" },
                callKey: "pref-batch-1",
            })
        )._unsafeUnwrap();
        expect(prefBatch.accepted).toBe(true);
        const prefBatchReplay = (
            await memory.write({
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                draft: {
                    kind: "preferences",
                    items: [
                        { text: "Prefer volcano plots with gene labels", source: "observed" },
                        { text: "Report confidence intervals alongside p-values", source: "observed" },
                    ],
                },
                author: { kind: "agent", id: "observer" },
                callKey: "pref-batch-1",
            })
        )._unsafeUnwrap();
        expect(prefBatchReplay).toEqual(prefBatch);

        const afterBatch = (
            await memory.readView({
                view: "about-me",
                scope: { kind: "user", orgId: ORG_A, userId: USER_1 },
                viewer: { orgId: ORG_A, userId: USER_1 },
                limit: 50,
            })
        )._unsafeUnwrap();
        expect(afterBatch.preferences.map((p) => p.text)).toEqual(["Report confidence intervals alongside p-values", "Prefer volcano plots with gene labels"]);

        // Batch analysis entries: atomic write + idempotent replay.
        const entryBatch = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entries",
                    items: [
                        { type: "constraint", text: "Exclude samples with RIN < 6" },
                        { type: "decision", text: "Use DESeq2 with apeglm shrinkage" },
                    ],
                },
                author: { kind: "agent", id: "observer" },
                callKey: "entry-batch-1",
            })
        )._unsafeUnwrap();
        expect(entryBatch.accepted).toBe(true);
        if (!entryBatch.accepted) throw new Error("unreachable");
        expect(entryBatch.entryIds).toHaveLength(2);
        const entryBatchReplay = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entries", items: [{ type: "constraint", text: "Exclude samples with RIN < 6" }] },
                author: { kind: "agent", id: "observer" },
                callKey: "entry-batch-1",
            })
        )._unsafeUnwrap();
        expect(entryBatchReplay).toEqual(entryBatch);

        // Blank viewer.userId is refused on evidence and catching-up views.
        const deniedEvidence = (
            await memory.readView({ view: "evidence", scope: { kind: "analysis", analysisId: ANALYSIS_A }, viewer: { userId: "   " } })
        )._unsafeUnwrapErr();
        expect(deniedEvidence.type).toBe("memory_access_denied");
        const deniedCatchingUp = (
            await memory.readView({ view: "catching-up", scope: { kind: "analysis", analysisId: ANALYSIS_A }, viewer: { userId: "" } })
        )._unsafeUnwrapErr();
        expect(deniedCatchingUp.type).toBe("memory_access_denied");
    });

    it("filters vector scoring to eligible entries, returns newest entries on empty recall, resolves stable message-id citations, and calls adapter purgeAnalysis", async () => {
        const embedding: EmbeddingProvider = {
            dimensions: 3,
            embed: () => okAsync([[1, 0, 0]]),
        };
        const memory = createPostgresMemory({ pool, embedding });
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: "t1" } });

        // 25 low-confidence entries all share identical [1, 0, 0] embeddings with 1 eligible high-confidence entry.
        for (let i = 0; i < 25; i += 1) {
            (
                await memory.write({
                    scope: { kind: "analysis", analysisId: ANALYSIS_A },
                    draft: { kind: "entry", type: "finding", text: `Low noise signal ${i}`, confidence: "low" },
                    author: { kind: "agent", id: "run-agent" },
                    session,
                })
            )._unsafeUnwrap();
        }
        (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "finding", text: "Eligible OXPHOS biomarker finding", confidence: "high" },
                author: { kind: "agent", id: "run-agent" },
                session,
            })
        )._unsafeUnwrap();

        // Eligible entry must NOT be crowded out of vector top-K by the 25 low-confidence rows.
        const recalled = (
            await memory.recall({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                query: "completely unrelated synonym",
                limit: 2,
                session,
            })
        )._unsafeUnwrap();
        expect(recalled.kind).toBe("analysis");
        if (recalled.kind !== "analysis") throw new Error("unreachable");
        expect(recalled.hits).toHaveLength(1);
        expect(recalled.hits[0]?.entry.text).toBe("Eligible OXPHOS biomarker finding");

        // Empty-query recall returns the NEWEST `limit` entries rather than oldest.
        for (let i = 1; i <= 5; i += 1) {
            (
                await memory.write({
                    scope: { kind: "analysis", analysisId: ANALYSIS_A },
                    draft: { kind: "entry", type: "constraint", text: `Rule number ${i}`, confidence: "high" },
                    author: { kind: "person", id: USER_1 },
                })
            )._unsafeUnwrap();
        }
        const latestTwo = (
            await memory.recall({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                query: "",
                types: ["constraint"],
                limit: 2,
            })
        )._unsafeUnwrap();
        expect(latestTwo.kind).toBe("analysis");
        if (latestTwo.kind !== "analysis") throw new Error("unreachable");
        expect(latestTwo.hits.map((h) => h.entry.text)).toEqual(["Rule number 4", "Rule number 5"]);

        // Stable `${threadId}:msg:${messageId}` citation is returned when display message carries an id and rejected after retraction.
        const threads = createThreadStore(pool);
        (await threads.createThread({ threadId: "chat-stable", analysisId: ANALYSIS_A, title: "Stable", userId: USER_1 }))._unsafeUnwrap();
        const history = createThreadHistory(pool);
        (
            await history.appendTurn("chat-stable", {
                modelMessages: [{ role: "user", content: "Adopt the biomarker panel goal." }],
                displayMessages: [{ id: "msg-user-42", role: "user", parts: [{ type: "text", text: "Adopt the biomarker panel goal." }] }],
            })
        )._unsafeUnwrap();
        const citation = (await findQuotedUserTurn(pool, { analysisId: ANALYSIS_A, threadId: "chat-stable", quote: "biomarker panel goal" }))._unsafeUnwrap();
        expect(citation).toBe("chat-stable:msg:msg-user-42");

        // Citing a modern row with an immutable message id by its mutable seq is rejected.
        const latestStableSeq = (await history.latestSeq("chat-stable"))._unsafeUnwrap();
        if (latestStableSeq === null) throw new Error("missing seq");
        const rejectedMutableSeq = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "goal",
                    text: "Should reject mutable seq when message id exists",
                    links: [{ relation: "quote_turn", target: `chat-stable:${latestStableSeq}` }],
                },
                author: { kind: "agent", id: "conversation-agent", chatId: "chat-stable" },
            })
        )._unsafeUnwrap();
        expect(rejectedMutableSeq).toMatchObject({ accepted: false, code: "invalid_quote_turn" });

        const acceptedGoal = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "goal",
                    text: "Validate biomarker panel",
                    links: [{ relation: "quote_turn", target: citation ?? "" }],
                },
                author: { kind: "agent", id: "conversation-agent", chatId: "chat-stable" },
            })
        )._unsafeUnwrap();
        expect(acceptedGoal.accepted).toBe(true);

        // Retracting the turn invalidates future writes citing that message id.
        (await history.retractLastTurn("chat-stable"))._unsafeUnwrap();
        const retractedGoal = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: {
                    kind: "entry",
                    type: "goal",
                    text: "Should fail after retraction",
                    links: [{ relation: "quote_turn", target: citation ?? "" }],
                },
                author: { kind: "agent", id: "conversation-agent", chatId: "chat-stable" },
            })
        )._unsafeUnwrap();
        expect(retractedGoal).toMatchObject({ accepted: false, code: "invalid_quote_turn" });

        // createAnalysisPurge invokes the optional memory.purgeAnalysis adapter hook preserving `this`.
        const purgedIds: string[] = [];
        const adapter = {
            purgedIds,
            purgeAnalysis(id: string) {
                this.purgedIds.push(id);
                return okAsync(undefined);
            },
        };
        const purge = createAnalysisPurge({
            pool,
            workflows: {
                findByIdPrefix: () => okAsync([]),
                cancel: () => okAsync(undefined),
                deleteWorkflows: () => okAsync(0),
            },
            memory: adapter,
        });
        (await purge.purgeAnalysis(ANALYSIS_A))._unsafeUnwrap();
        expect(adapter.purgedIds).toEqual([ANALYSIS_A]);
    });

    it("stores and embeds no secret of an entry, of a preference, or of a run, and keeps normal text", async () => {
        const embedded: string[] = [];
        const embedding: EmbeddingProvider = {
            dimensions: 3,
            embed: (texts) => {
                embedded.push(...texts);
                return okAsync(texts.map(() => [1, 0, 0]));
            },
        };
        const memory = createPostgresMemory({ pool, embedding });
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: "t1" } });
        const scope = { kind: "analysis", analysisId: ANALYSIS_A } as const;
        const author = { kind: "agent", id: "conversation-agent" } as const;
        const whole = ["ghp_", "x7Kq2ZmR9tLw4VbN8cYh3JpGd6TsXe1UaWo5"].join("");
        const split = `${whole.slice(0, 20)}\u2800${whole.slice(20)}`;
        const normal = "a bearer of the BRCA1 mutation in sk-mel-28 GRCh38 DESeq2 log2FC";
        await seedRun(ANALYSIS_A, "run-secret");
        const quote = await seedUserMessage(ANALYSIS_A, "thread-secret", "Let us map the resistance drivers.");
        const splitBy = (gap: string): string => `${whole.slice(0, 20)}${gap}${whole.slice(20)}`;

        const writes: MemoryWriteInput[] = [
            {
                scope,
                author,
                session,
                draft: {
                    kind: "entry",
                    type: "constraint",
                    title: `Use ${whole}`,
                    text: `Upload with ${split}, or ${[0, 10, 20, 30].map((at) => whole.slice(at, at + 10)).join(" ")}.`,
                },
            },
            {
                scope,
                author,
                session,
                draft: {
                    kind: "entry",
                    type: "goal",
                    title: `Map with ${splitBy(" ")}`,
                    text: `Map the drivers with ${splitBy("\n")} and ${splitBy("\u200b")}`,
                    links: [{ relation: "quote_turn", target: quote }],
                },
            },
            {
                scope,
                author,
                session,
                draft: { kind: "entries", items: [{ type: "caveat", text: normal }] },
            },
            { scope: { kind: "user", orgId: ORG_A, userId: USER_1 }, author, draft: { kind: "preference", text: `Sign in with ${split}` } },
            {
                scope,
                author,
                session,
                draft: {
                    kind: "run-ended",
                    runId: "run-secret",
                    synthesis: {
                        runId: "run-secret",
                        findings: [
                            {
                                title: `The table loads with ${split}`,
                                description: "It comes from postgres://admin:hunt er2@db/x.",
                                verdict: "supported",
                                confidence: "high",
                                confirmation: "read",
                                stepId: "T1S1",
                                references: [],
                                files: [],
                                deliverables: [],
                            },
                        ],
                        limitations: [`The key ${split} was in the log`],
                    },
                },
            },
        ];
        for (const write of writes) expect((await memory.write(write))._unsafeUnwrap()).toMatchObject({ accepted: true });

        const { rows } = await pool.query<{ row: string }>(
            "SELECT to_jsonb(e)::text AS row FROM cortex_memory_entries e UNION ALL SELECT to_jsonb(l)::text FROM cortex_memory_links l UNION ALL SELECT to_jsonb(u)::text FROM cortex_user_memory u",
        );
        const stored = rows.map(({ row }) => row).join("\n");
        for (const { row } of rows.filter(({ row: shown }) => !shown.includes(normal) && !shown.includes('"relation"'))) expect(row).toContain("[REDACTED: ");
        for (const text of [stored, embedded.join("\n")]) {
            expect(text).toContain("[REDACTED: GitHub Token]");
            expect(text).toContain("[REDACTED: Connection String]");
            expect(text).toContain(normal);
            for (const part of [whole.slice(4, 20), whole.slice(20), whole.slice(20, 30), "hunt er2", "er2@db"]) expect(text).not.toContain(part);
        }
    });

    describe("many preferences of one person", () => {
        const scope = { kind: "user", orgId: ORG_A, userId: USER_1 } as const;
        const author = { kind: "agent", id: "observer" } as const;
        const viewer = { orgId: ORG_A, userId: USER_1 };

        async function prefer(texts: readonly string[], supersedes: readonly string[] = []): Promise<readonly string[]> {
            const items = texts.map((item, index) => ({ text: item, supersedes: supersedes[index] }));
            const written = (await createPostgresMemory({ pool }).write({ scope, draft: { kind: "preferences", items }, author }))._unsafeUnwrap();
            if (!written.accepted) throw new Error(written.reason);
            return written.entryIds;
        }

        const named = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);

        async function page(limit: number, cursor?: string) {
            const view = (await createPostgresMemory({ pool }).readView({ view: "about-me", scope, viewer, limit, cursor }))._unsafeUnwrap();
            return { texts: view.preferences.map((preference) => preference.text), nextCursor: view.nextCursor };
        }

        it("The pages hold each active preference one time", async () => {
            const old = await prefer(named("old", 3));
            await prefer(named("new", 3), old);
            await prefer(named("later", 4));

            const first = await page(3);
            const second = await page(3, first.nextCursor ?? undefined);
            const third = await page(3, second.nextCursor ?? undefined);

            expect(first.texts).toEqual(["later 4", "later 3", "later 2"]);
            expect(second.texts).toEqual(["later 1", "new 3", "new 2"]);
            expect(third).toEqual({ texts: ["new 1"], nextCursor: null });
        });

        it("A dropped preference is on no page", async () => {
            const [dropped] = await prefer(["old"]);
            const items = [{ text: "forget the old one", drops: dropped }];
            (await createPostgresMemory({ pool }).write({ scope, draft: { kind: "preferences", items }, author }))._unsafeUnwrap();

            expect((await page(3)).texts).toEqual(["forget the old one"]);
        });

        it("A preference of a chat reaches a report of the same person in the same organization, and no other report", async () => {
            const [old] = await prefer(["Use APA citations."]);
            await prefer(["Use Vancouver citations."], [old ?? ""]);
            const cardOf = async (person: { readonly userId: string; readonly orgId?: string }): Promise<string[]> => {
                const records = await contextRecordsFor(
                    { threadId: "report-1", threadType: "report", analysisId: ANALYSIS_A, userInput: "", memory: createPostgresMemory({ pool }), ...person },
                    [],
                );
                return records.map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)));
            };

            expect(await cardOf({ orgId: ORG_A, userId: USER_1 })).toEqual(["[Preferences from earlier chats]\nYour preferences:\n- Use Vancouver citations."]);
            expect(await cardOf({ orgId: ORG_B, userId: USER_1 })).toEqual([]);
            expect(await cardOf({ orgId: ORG_A, userId: USER_2 })).toEqual([]);
            expect(await cardOf({ userId: USER_1 })).toEqual([]);
        });

        it("A recall ranks only the newest 1,000", async () => {
            await prefer(["needle in the oldest", "needle in the next", ...named("later", 999)]);

            const recalled = (await createPostgresMemory({ pool }).recall({ scope, query: "needle", limit: 5 }))._unsafeUnwrap();

            expect(recalled.kind === "user" && recalled.hits.map((hit) => hit.preference.text)).toEqual(["needle in the next"]);
        });

        it("gives no cursor when the last page is full", async () => {
            await prefer(named("later", 3));

            expect((await page(3)).nextCursor).toBeNull();
        });

        it("A new preference between two pages", async () => {
            await prefer(named("later", 4));
            const cursor = (await page(2)).nextCursor ?? undefined;
            const before = await page(2, cursor);

            await prefer(["the newest"]);

            expect(before.texts).toEqual(["later 2", "later 1"]);
            expect(await page(2, cursor)).toEqual(before);
        });

        it.each([
            [0, 1],
            [2.5, 2],
            [Number.NaN, 1],
            [201, 200],
        ])("takes a limit of %d as %d", async (limit, count) => {
            await prefer(named("later", 201));

            expect((await page(limit)).texts).toHaveLength(count);
        });

        it.each(["", "!!", Buffer.from("soon").toString("base64url"), Buffer.from("9".repeat(20)).toString("base64url")])(
            "A bad cursor: %j",
            async (cursor) => {
                const failed = await createPostgresMemory({ pool }).readView({ view: "about-me", scope, viewer, limit: 3, cursor });

                expect(failed._unsafeUnwrapErr()).toEqual({ type: "invalid_cursor" });
            },
        );

        it("The card of a person with many preferences", async () => {
            const old = await prefer(named("old", 30));
            await prefer(named("new", 30), old);

            const turn = await createPostgresMemory({ pool }).readTurn({ ...viewer, analysisId: ANALYSIS_A, chatId: "chat-1", fresh: true, userMessage: "" });

            const shown = named("new", 30)
                .slice(10)
                .map((item) => `- ${item}`);
            const preferences = ["Your preferences:", "- (Older entries are not here, recall_memory gives them.)", ...shown];
            expect(turn._unsafeUnwrap().records[0]?.text.split("\n")).toEqual(["[Analysis memory]", ...preferences, "No adopted goal yet."]);

            const report = {
                threadId: "report-1",
                threadType: "report",
                analysisId: ANALYSIS_A,
                userInput: "",
                memory: createPostgresMemory({ pool }),
            } as const;
            const [card] = await contextRecordsFor({ ...report, ...viewer }, []);
            expect(card?.content).toBe(["[Preferences from earlier chats]", "Your preferences:", "- (Older entries are not here.)", ...shown].join("\n"));
        });

        it("A recall with the replaced preferences", async () => {
            const old = await prefer(["Use box plots"]);
            await prefer(["Use violin plots"], old);
            const recall = async (includeInactive: boolean, query: string): Promise<string[]> => {
                const found = (await createPostgresMemory({ pool }).recall({ scope, query, includeInactive }))._unsafeUnwrap();
                return found.kind === "user" ? found.hits.map((hit) => hit.preference.text) : [];
            };

            expect(await recall(false, "")).toEqual(["Use violin plots"]);
            expect(await recall(true, "")).toEqual(["Use box plots", "Use violin plots"]);
            expect(await recall(false, "box plots")).toEqual(["Use violin plots"]);
            expect(await recall(true, "box plots")).toEqual(["Use box plots", "Use violin plots"]);
        });
    });
});

describe("readView findings", () => {
    const viewer = { userId: USER_1 };

    function row(id: string, overrides: Partial<NewAnalysisEntryRow> = {}): NewAnalysisEntryRow {
        return {
            id,
            type: "finding",
            text: `Text of ${id}`,
            confidence: "medium",
            origin: "chat",
            author: { kind: "agent", id: "conversation-agent" },
            links: [],
            ...overrides,
        };
    }

    async function seed(analysisId: string, entries: readonly NewAnalysisEntryRow[]): Promise<void> {
        const appended = (await appendAnalysisEntries(pool, { analysisId, entries }))._unsafeUnwrap();
        expect(appended.kind).toBe("ok");
    }

    const person = { kind: "person", id: USER_1 } as const;

    /** A log of each way a link changes a finding. `p` keeps the ids of two analyses apart. */
    function stateLog(p: string): NewAnalysisEntryRow[] {
        const link = (relation: NewAnalysisEntryRow["links"][number]["relation"], target: string) => ({ relation, target: `${p}${target}` });
        const runOf = (runId: string) => ({ relation: "from_run", target: runId }) as const;
        return [
            row(`${p}high`, { confidence: "high" }),
            row(`${p}alone`),
            row(`${p}supported`, { links: [runOf("run-1")] }),
            row(`${p}other-run`, { type: "caveat", links: [runOf("run-2"), link("supports", "supported")] }),
            row(`${p}same-run`, { links: [runOf("run-1")] }),
            row(`${p}same-run-supporter`, { type: "decision", links: [runOf("run-1"), link("supports", "same-run")] }),
            row(`${p}by-person`),
            row(`${p}person-supporter`, { type: "decision", author: person, links: [link("supports", "by-person")] }),
            row(`${p}low`, { confidence: "low" }),
            row(`${p}unsupported`, { confidence: "high", verdict: "not_supported" }),
            row(`${p}superseded`, { confidence: "high" }),
            row(`${p}superseder`, { confidence: "high", links: [link("supersedes", "superseded")] }),
            row(`${p}kept`, { confidence: "high" }),
            row(`${p}weak-superseder`, { links: [link("supersedes", "kept")] }),
            row(`${p}dropped`, { confidence: "high" }),
            row(`${p}dropper`, { type: "decision", links: [link("drops", "dropped")] }),
            row(`${p}refined`, { confidence: "high" }),
            row(`${p}refiner`, { confidence: "high", links: [link("refines", "refined")] }),
            row(`${p}refuted`, { confidence: "high" }),
            row(`${p}person-refuter`, { author: person, links: [link("refutes", "refuted")] }),
            row(`${p}contested`, { confidence: "high" }),
            row(`${p}challenger`, { confidence: "high", links: [link("refutes", "contested")] }),
            row(`${p}refuted-challenger`, { confidence: "high", links: [link("refutes", "contested")] }),
            row(`${p}refutes-the-refuter`, { type: "decision", author: person, links: [link("refutes", "refuted-challenger")] }),
            row(`${p}only-refuted-refuter`, { confidence: "high" }),
            row(`${p}dead-refuter`, { links: [link("refutes", "only-refuted-refuter")] }),
            row(`${p}kills-dead-refuter`, { type: "decision", author: person, links: [link("refutes", "dead-refuter")] }),
            row(`${p}question`, { type: "question" }),
            row(`${p}hypothesis`, { type: "hypothesis" }),
            row(`${p}hypothesis-challenger`, { links: [link("refutes", "hypothesis")] }),
            row(`${p}refuted-hypothesis`, { type: "hypothesis" }),
            row(`${p}challenger-of-refuted`, { links: [link("refutes", "refuted-hypothesis")] }),
            row(`${p}hypothesis-refuter`, { type: "decision", author: person, links: [link("refutes", "refuted-hypothesis")] }),
            row(`${p}duplicate`, { confidence: "high", links: [link("duplicates", "high")] }),
            row(`${p}duplicate-challenger`, { links: [link("duplicates", "high"), link("refutes", "contested")] }),
            row(`${p}answered`, { confidence: "high" }),
            row(`${p}answerer`, { type: "decision", links: [link("answers", "answered")] }),
            row(`${p}goal-server`, { type: "decision", links: [link("serves_goal", "alone"), link("serves_goal", "high")] }),
            row(`${p}duplicate-of-alone`, { type: "caveat", links: [link("duplicates", "alone")] }),
            row(`${p}high-supporter`, { type: "decision", author: person, links: [link("supports", "high"), link("supports", "refuted")] }),
            row(`${p}low-supporter`, { type: "decision", confidence: "low", author: person, links: [link("supports", "alone")] }),
            row(`${p}low-refuter`, { confidence: "low", author: person, links: [link("refutes", "high"), link("refutes", "contested")] }),
            row(`${p}low-hypothesis`, { type: "hypothesis", confidence: "low" }),
            row(`${p}challenger-of-low`, { links: [link("refutes", "low-hypothesis")] }),
        ];
    }

    /** `count` new entries, each with one link of each relation of `relations` to `target`. */
    async function seedSources(
        target: string,
        count: number,
        relations: readonly NewAnalysisEntryRow["links"][number]["relation"][],
        confidence: NewAnalysisEntryRow["confidence"] = "medium",
    ): Promise<void> {
        await pool.query(
            `WITH sources AS (
                 INSERT INTO cortex_memory_entries (id, analysis_id, type, text, confidence, origin, author_kind, author_id)
                 SELECT $2 || '-' || $5 || '-' || i, $1, 'caveat', 'A source', $5, 'chat', 'agent', 'conversation-agent'
                 FROM generate_series(1, $3::int) AS i
                 RETURNING id
             )
             INSERT INTO cortex_memory_links (analysis_id, source_id, relation, target, target_entry_id)
             SELECT $1, sources.id, relation, $2, $2 FROM sources CROSS JOIN unnest($4::text[]) AS relation`,
            [ANALYSIS_A, target, count, relations, confidence],
        );
    }

    async function readFindings(memory: MemoryPort, refs: readonly { analysisId: string; findingId: string }[]) {
        return (await memory.readView({ view: "findings", refs, viewer }))._unsafeUnwrap().findings;
    }

    /** The findings that the Evidence view of an analysis shows. */
    async function shownByEvidence(memory: MemoryPort, analysisId: string): Promise<Map<string, MemoryEntryWithState>> {
        const view = (await memory.readView({ view: "evidence", scope: { kind: "analysis", analysisId }, viewer }))._unsafeUnwrap();
        const shown = [...view.confirmedFindings, ...view.contestedPairs.flatMap((pair) => [pair.target, ...pair.challengers])];
        return new Map(shown.filter((entry) => entry.type === "finding").map((entry) => [entry.id, entry]));
    }

    it("gives the findings of two analyses in the order of the refs, each one time, and only for their own analysis", async () => {
        const memory = createPostgresMemory({ pool });
        await seed(ANALYSIS_A, [row("a1", { confidence: "high", title: "A one" }), row("a2", { confidence: "high" }), row("a-goal", { type: "decision" })]);
        await seed(ANALYSIS_B, [row("b1", { confidence: "high" })]);

        const found = await readFindings(memory, [
            { analysisId: ANALYSIS_B, findingId: "b1" },
            { analysisId: ANALYSIS_A, findingId: "a2" },
            { analysisId: ANALYSIS_B, findingId: "a1" },
            { analysisId: ANALYSIS_A, findingId: "no-such-entry" },
            { analysisId: ANALYSIS_A, findingId: "a-goal" },
            { analysisId: ANALYSIS_B, findingId: "b1" },
            { analysisId: ANALYSIS_A, findingId: "a1" },
        ]);

        expect(found.map((entry) => [entry.analysisId, entry.id])).toEqual([
            [ANALYSIS_B, "b1"],
            [ANALYSIS_A, "a2"],
            [ANALYSIS_A, "a1"],
        ]);
        expect(found[2]).toMatchObject({ title: "A one", text: "Text of a1", state: "active", confirmed: true });
    });

    it("gives the state and the findings of the Evidence view, for each way that a link changes a finding", async () => {
        const memory = createPostgresMemory({ pool });
        const logs = [
            { analysisId: ANALYSIS_A, log: stateLog("a-") },
            { analysisId: ANALYSIS_B, log: stateLog("b-") },
        ];
        for (const { analysisId, log } of logs) await seed(analysisId, log);
        const refs = logs.flatMap(({ analysisId, log }) => log.map((entry) => ({ analysisId, findingId: entry.id })));

        const found = await readFindings(memory, refs);

        const expected: (MemoryEntryWithState & { analysisId: string })[] = [];
        for (const { analysisId, log } of logs) {
            const shown = await shownByEvidence(memory, analysisId);
            const full = new Map(deriveEntries((await loadAnalysisEntries(pool, analysisId))._unsafeUnwrap()).map((entry) => [entry.id, entry]));
            for (const { id } of log) {
                const entry = shown.get(id);
                if (entry === undefined) continue;
                expect(full.get(id)).toEqual(entry);
                expected.push({ ...entry, analysisId });
            }
        }
        expect(found).toEqual(expected);
        // Pin the set, thus an Evidence view that shows nothing does not make the comparison pass.
        expect(found.filter((entry) => entry.analysisId === ANALYSIS_A).map((entry) => [entry.id.slice(2), entry.state])).toEqual([
            ["high", "active"],
            ["supported", "active"],
            ["by-person", "active"],
            ["superseder", "active"],
            ["kept", "active"],
            ["refiner", "active"],
            ["contested", "contested"],
            ["challenger", "active"],
            ["only-refuted-refuter", "contested"],
            ["hypothesis-challenger", "active"],
            ["duplicate-challenger", "active"],
        ]);
    });

    it("sends one query for any count of refs, and none for an empty list", async () => {
        const ids = Array.from({ length: 30 }, (_, i) => `n${i}`);
        await seed(
            ANALYSIS_A,
            ids.flatMap((id) => [row(id, { confidence: "high" }), row(`${id}-c`, { confidence: "high", links: [{ relation: "refutes", target: id }] })]),
        );
        const counted = countingQuerier(pool);
        const memory = createPostgresMemory({ pool: counted.pool });
        const refs = ids.map((findingId) => ({ analysisId: ANALYSIS_A, findingId }));

        expect(await readFindings(memory, [])).toEqual([]);
        expect(counted.calls()).toBe(0);
        expect(await readFindings(memory, refs.slice(0, 1))).toHaveLength(1);
        expect(counted.calls()).toBe(1);
        expect(await readFindings(memory, refs)).toHaveLength(30);
        expect(counted.calls()).toBe(2);
    });

    const tooLarge = { type: "finding_neighborhoods_too_large", limit: 2_000 } as const;

    async function readOne(findingId: string) {
        return createPostgresMemory({ pool }).readView({ view: "findings", refs: [{ analysisId: ANALYSIS_A, findingId }], viewer });
    }

    it("gives a typed error, and no cut, when one read needs more than 2,000 entries", async () => {
        await seed(ANALYSIS_A, [row("at-bound", { confidence: "high" }), row("over", { confidence: "high" })]);
        await seedSources("at-bound", 1_999, ["refutes"]);
        await seedSources("over", 2_000, ["refutes"]);

        expect((await readOne("at-bound"))._unsafeUnwrap().findings.map((entry) => [entry.id, entry.state])).toEqual([["at-bound", "contested"]]);
        expect((await readOne("over"))._unsafeUnwrapErr()).toEqual(tooLarge);
    });

    it("gives the typed error when the state links pass 2,000 and the entries do not", async () => {
        await seed(ANALYSIS_A, [row("twice", { confidence: "high" })]);
        await seedSources("twice", 1_001, ["refutes", "drops"]);

        expect((await readOne("twice"))._unsafeUnwrapErr()).toEqual(tooLarge);
    });

    it("does not count a link that cannot change the answer", async () => {
        await seed(ANALYSIS_A, [row("busy", { confidence: "high" })]);
        await seedSources("busy", 2_001, ["supports", "serves_goal", "duplicates"]);
        await seedSources("busy", 2_001, ["refutes"], "low");

        expect((await readOne("busy"))._unsafeUnwrap().findings.map((entry) => [entry.id, entry.state])).toEqual([["busy", "active"]]);
    });

    it("refuses more than 200 refs and a blank viewer, with no query", async () => {
        const counted = countingQuerier(pool);
        const memory = createPostgresMemory({ pool: counted.pool });
        const refs = Array.from({ length: 201 }, (_, i) => ({ analysisId: ANALYSIS_A, findingId: `n${i}` }));

        const tooMany = await memory.readView({ view: "findings", refs, viewer });
        expect(tooMany._unsafeUnwrapErr()).toEqual({ type: "too_many_finding_refs", limit: 200 });
        const blank = await memory.readView({ view: "findings", refs: refs.slice(0, 1), viewer: { userId: "  " } });
        expect(blank._unsafeUnwrapErr()).toMatchObject({ type: "memory_access_denied" });
        expect(counted.calls()).toBe(0);
        expect(await readFindings(memory, refs.slice(0, 200))).toEqual([]);
        expect(counted.calls()).toBe(1);
    });
});
