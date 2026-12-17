import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { MemoryLink } from "../port.js";
import { appendAnalysisEntries, loadAnalysisEntries, type NewAnalysisEntryRow } from "../postgres-store.js";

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
            { relation: "cites", target: "doi:10.1234/example" },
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
    });
});
