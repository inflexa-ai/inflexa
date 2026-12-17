import { expect, it } from "bun:test";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { loadAnalysisEntries } from "../../memory/postgres-store.js";
import { initCortexState } from "../init.js";
import { forgetMigrationsFrom } from "./migration-replay.js";

const MIGRATION = "20261217120000_add_the_memory_module_tables";

it("copies legacy working memory and its run citations once at cutover", async () => {
    const { pool, drop } = await withSchema("memory_cutover");
    try {
        await pool.query("DROP TABLE cortex_memory_links, cortex_memory_embeddings, cortex_memory_entries, cortex_user_memory, cortex_memory_writes");
        const valid = {
            goal: "Compare treatment and control",
            constraints: [
                { id: "spike-ins", text: "Keep spike-ins", origin: "user" },
                { id: "", text: "Report effect sizes", origin: "analysis" },
                { text: "  " },
            ],
            hypotheses: [{ id: "batch", text: "Batch explains the outlier" }, null],
            findings: {
                "run-a": [{ text: "The contrast is estimable" }, { id: "blank", text: "" }],
                "run-b": [{ id: "outlier", text: "One outlier tracks the batch" }],
                broken: { text: "A finding list must be an array" },
            },
        };
        const malformed = { goal: "  ", constraints: { text: "Malformed" }, hypotheses: null, findings: [] };
        await pool.query("INSERT INTO cortex_working_memory (analysis_id, data) VALUES ('a1', $1::jsonb), ('a2', $2::jsonb)", [
            JSON.stringify(valid),
            JSON.stringify(malformed),
        ]);
        const migrate = async (): Promise<void> => {
            await forgetMigrationsFrom(pool, MIGRATION);
            await initCortexState(pool);
        };

        await migrate();

        const entries = unwrapOrThrow(await loadAnalysisEntries(pool, "a1"));
        expect(
            entries.map(({ id, type, text, confidence, origin, author, links }) => [
                id,
                type,
                text,
                confidence,
                origin,
                author.kind,
                author.id,
                author.runId,
                links,
            ]),
        ).toEqual([
            ["wm_constraint_a1_spike-ins", "constraint", "Keep spike-ins", "high", "chat", "person", "legacy-working-memory", undefined, []],
            ["wm_constraint_a1_2", "constraint", "Report effect sizes", "high", "chat", "agent", "legacy-working-memory", undefined, []],
            [
                "wm_finding_a1_run-a_1",
                "finding",
                "The contrast is estimable",
                "medium",
                "synthesis",
                "agent",
                "legacy-working-memory",
                "run-a",
                [{ relation: "from_run", target: "run-a" }],
            ],
            [
                "wm_finding_a1_run-b_outlier",
                "finding",
                "One outlier tracks the batch",
                "medium",
                "synthesis",
                "agent",
                "legacy-working-memory",
                "run-b",
                [{ relation: "from_run", target: "run-b" }],
            ],
            ["wm_goal_a1", "hypothesis", "Compare treatment and control", "medium", "chat", "agent", "legacy-working-memory", undefined, []],
            ["wm_hypothesis_a1_batch", "hypothesis", "Batch explains the outlier", "medium", "chat", "agent", "legacy-working-memory", undefined, []],
        ]);
        expect(entries.find(({ id }) => id === "wm_goal_a1")?.title).toBe("Legacy goal (pending adoption)");
        expect(unwrapOrThrow(await loadAnalysisEntries(pool, "a2"))).toEqual([]);

        await migrate();

        expect(unwrapOrThrow(await loadAnalysisEntries(pool, "a1"))).toEqual(entries);
        const { rows } = await pool.query("SELECT analysis_id, data FROM cortex_working_memory ORDER BY analysis_id");
        expect(rows).toEqual([
            { analysis_id: "a1", data: valid },
            { analysis_id: "a2", data: malformed },
        ]);
    } finally {
        await drop();
    }
});
