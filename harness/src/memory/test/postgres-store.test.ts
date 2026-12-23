import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { upsertAnalysis } from "../../state/index.js";
import { upsertStepItems, type ItemOf } from "../../state/items.js";
import { syntheticUserMessage } from "../ai-sdk-message-storage.js";
import type { MemoryLink } from "../port.js";
import { appendAnalysisEntries, findQuotedUserTurn, findQuotedUserTurns, loadAnalysisEntries, type NewAnalysisEntryRow } from "../postgres-store.js";
import { createThreadHistory } from "../thread-history.js";
import { createThreadStore } from "../thread-store.js";

const analysisId = "analysis-a";
const finding = {
    id: "finding-a",
    type: "finding",
    text: "The result follows from the reported data.",
    confidence: "medium",
    origin: "synthesis",
    author: { kind: "agent", id: "fold" },
    links: [],
} satisfies NewAnalysisEntryRow;

function outputItem(path: string): ItemOf<"step"> {
    const origin = {
        by: "step",
        runId: "r1",
        stepId: "s1",
        stepTitle: "Step",
        role: "output",
        hash: "sha256:h",
        artifactType: "output",
        template: null,
    } as const;
    return { path, sizeBytes: 1, format: null, columns: null, kind: "file", origin };
}

describe("Postgres analysis entries", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("memory_store"));
    });

    afterEach(async () => {
        await drop();
    });

    it("stores each external reference once without an entry foreign key and returns it on load", async () => {
        const links: readonly MemoryLink[] = [
            { relation: "file", target: "results/counts.tsv" },
            { relation: "deliverable", target: "report-final" },
            { relation: "cites", target: "pmid:12345678" },
        ];
        const appended = unwrapOrThrow(await appendAnalysisEntries(pool, { analysisId, entries: [{ ...finding, links: [...links, ...links] }] }));

        expect(appended).toEqual({ kind: "ok", entryIds: [finding.id], replayed: false });
        const { rows } = await pool.query(
            `SELECT relation, target, target_entry_id FROM cortex_memory_links
             WHERE analysis_id = $1 AND source_id = $2 ORDER BY id`,
            [analysisId, finding.id],
        );
        expect(rows).toEqual(links.map((link) => ({ ...link, target_entry_id: null })));
        expect(unwrapOrThrow(await loadAnalysisEntries(pool, analysisId)).map((entry) => entry.links)).toEqual([links]);

        await expect(pool.query("UPDATE cortex_memory_links SET target = '   ' WHERE relation = 'file'")).rejects.toMatchObject({
            code: "23514",
            constraint: "cortex_memory_links_target_check",
        });
        await expect(
            pool.query("UPDATE cortex_memory_links SET target = source_id, target_entry_id = source_id WHERE relation = 'file'"),
        ).rejects.toMatchObject({
            code: "23514",
        });
        await expect(pool.query("UPDATE cortex_memory_links SET target = $1 WHERE relation = 'file'", ["é".repeat(257)])).rejects.toMatchObject({
            code: "23514",
            constraint: "cortex_memory_links_external_target_length_check",
        });
    });

    it("accepts indexed file and deliverable links and rejects absent or foreign artifacts", async () => {
        const otherAnalysisId = "analysis-b";
        const file = "results/counts.tsv";
        const deliverable = "reports/final.md";
        const links: readonly MemoryLink[] = [
            { relation: "file", target: file },
            { relation: "deliverable", target: deliverable },
        ];
        const project = { kind: "analysis", projectId: "p1" } as const;
        unwrapOrThrow(await upsertStepItems(pool, { ...project, analysisId }, [outputItem(file), outputItem(deliverable)]));
        unwrapOrThrow(await upsertStepItems(pool, { ...project, analysisId: otherAnalysisId }, [outputItem("results/foreign.tsv")]));

        const accepted = unwrapOrThrow(await appendAnalysisEntries(pool, { analysisId, entries: [{ ...finding, links }], validateRunIds: true }));
        expect(accepted).toEqual({ kind: "ok", entryIds: [finding.id], replayed: false });
        expect(unwrapOrThrow(await loadAnalysisEntries(pool, analysisId)).map((entry) => entry.links)).toEqual([links]);

        for (const { relation } of links) {
            for (const target of ["results/absent.tsv", "results/foreign.tsv"]) {
                const rejected = unwrapOrThrow(
                    await appendAnalysisEntries(pool, {
                        analysisId,
                        entries: [{ ...finding, id: "finding-b", links: [{ relation, target }] }],
                        validateRunIds: true,
                    }),
                );
                expect(rejected).toEqual({ kind: "unknown_link_target", target });
            }
        }
        expect(unwrapOrThrow(await loadAnalysisEntries(pool, analysisId)).map((entry) => entry.id)).toEqual([finding.id]);
    });

    it.each([
        { relation: "file", target: "" },
        { relation: "deliverable", target: "   " },
        { relation: "cites", target: "\t\n\u00a0" },
    ] satisfies MemoryLink[])("rejects a blank $relation reference without inserting the batch", async ({ relation, target }) => {
        const appended = unwrapOrThrow(
            await appendAnalysisEntries(pool, {
                analysisId,
                entries: [finding, { ...finding, id: "finding-b", links: [{ relation, target }] }],
            }),
        );

        expect(appended).toEqual({ kind: "unknown_link_target", target });
        expect(unwrapOrThrow(await loadAnalysisEntries(pool, analysisId))).toEqual([]);
    });

    it.each([
        { relation: "file", target: "é".repeat(257), reason: "byte limit" },
        { relation: "deliverable", target: "é".repeat(257), reason: "byte limit" },
        { relation: "file", target: " /results/absolute.tsv", reason: "absolute path" },
        { relation: "deliverable", target: "/reports/absolute.md", reason: "absolute path" },
        { relation: "file", target: "results/../counts.tsv", reason: "parent directory" },
        { relation: "deliverable", target: "../final.md", reason: "parent directory" },
        { relation: "file", target: "results/counts\t.tsv", reason: "control character" },
        { relation: "deliverable", target: "reports/final\n.md", reason: "control character" },
        { relation: "cites", target: "doi:10.1234/example", reason: "non-PMID citation" },
        { relation: "cites", target: `pmid:${"1".repeat(60)}`, reason: "byte limit" },
    ] satisfies (MemoryLink & { reason: string })[])("rejects a $relation reference for $reason", async ({ relation, target }) => {
        for (const validateRunIds of [false, true]) {
            const appended = unwrapOrThrow(
                await appendAnalysisEntries(pool, { analysisId, entries: [{ ...finding, links: [{ relation, target }] }], validateRunIds }),
            );
            expect(appended).toEqual({ kind: "unknown_link_target", target });
        }
        expect(unwrapOrThrow(await loadAnalysisEntries(pool, analysisId))).toEqual([]);
    });

    it("round-trips optional verdicts and rejects an invalid verdict in Postgres", async () => {
        const appended = unwrapOrThrow(
            await appendAnalysisEntries(pool, {
                analysisId,
                entries: [
                    { ...finding, verdict: "supported" },
                    { ...finding, id: "finding-b", verdict: "not_supported" },
                    { ...finding, id: "finding-c" },
                ],
            }),
        );

        expect(appended).toEqual({ kind: "ok", entryIds: [finding.id, "finding-b", "finding-c"], replayed: false });
        const entries = unwrapOrThrow(await loadAnalysisEntries(pool, analysisId));
        expect(entries.map(({ id, verdict }) => [id, verdict])).toEqual([
            [finding.id, "supported"],
            ["finding-b", "not_supported"],
            ["finding-c", undefined],
        ]);
        await expect(pool.query("UPDATE cortex_memory_entries SET verdict = $1 WHERE id = $2", ["undecided", finding.id])).rejects.toMatchObject({
            code: "23514",
            constraint: "cortex_memory_entries_verdict_check",
        });
        await expect(pool.query("UPDATE cortex_memory_entries SET type = 'hypothesis' WHERE id = $1", [finding.id])).rejects.toMatchObject({
            code: "23514",
            constraint: "cortex_memory_entries_verdict_check",
        });
    });

    it("verifies ordered quotes in one query and skips the query for an empty batch", async () => {
        const threadId = "chat-a";
        unwrapOrThrow(await upsertAnalysis(pool, analysisId, null));
        unwrapOrThrow(await createThreadStore(pool).createThread({ threadId, analysisId, title: "Quotes", userId: "user-a" }));
        const history = createThreadHistory(pool);
        unwrapOrThrow(
            await history.appendTurn(threadId, {
                modelMessages: [{ role: "user", content: "Compare batches in the baseline." }],
                displayMessages: [],
            }),
        );
        const legacySeq = unwrapOrThrow(await history.latestSeq(threadId));
        if (legacySeq === null) throw new Error("Missing sequence for the legacy user message");
        unwrapOrThrow(
            await history.appendTurn(threadId, {
                modelMessages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: "Compare batches" },
                            { type: "text", text: "with the updated control." },
                        ],
                    },
                    syntheticUserMessage("Synthetic text"),
                    { role: "assistant", content: "Assistant text" },
                ],
                displayMessages: [{ id: "user-quote", role: "user", parts: [{ type: "text", text: "Compare batches with the updated control." }] }],
            }),
        );

        const query = spyOn(pool, "query");
        try {
            expect(unwrapOrThrow(await findQuotedUserTurns(pool, { analysisId, threadId, quotes: [] }))).toEqual([]);
            expect(query).toHaveBeenCalledTimes(0);

            const quotes = [
                "UPDATED\tcontrol",
                "missing text",
                "in the baseline",
                "compare batches",
                "Synthetic text",
                "Assistant text",
                "\t",
                "UPDATED\tcontrol",
            ];
            const citation = `${threadId}:msg:user-quote`;
            expect(unwrapOrThrow(await findQuotedUserTurns(pool, { analysisId, threadId, quotes }))).toEqual([
                citation,
                null,
                `${threadId}:${legacySeq}`,
                citation,
                null,
                null,
                null,
                citation,
            ]);
            expect(query).toHaveBeenCalledTimes(1);
        } finally {
            query.mockRestore();
        }
        expect(unwrapOrThrow(await findQuotedUserTurns(pool, { analysisId: "analysis-b", threadId, quotes: ["compare batches"] }))).toEqual([null]);
        expect(unwrapOrThrow(await findQuotedUserTurn(pool, { analysisId, threadId, quote: "updated control" }))).toBe(`${threadId}:msg:user-quote`);
    });
});
