import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { presentAt } from "../../lib/present.js";
import { loadAnalysisStatus, upsertAnalysis } from "../analyses.js";

type StateRow = {
    status: string;
    context: string | null;
    created_at: string;
    updated_at: string;
};

async function rowOf(pool: Pool, analysisId: string): Promise<StateRow> {
    const { rows } = await pool.query<StateRow>("SELECT status, context, created_at, updated_at FROM cortex_analysis_state WHERE analysis_id = $1", [
        analysisId,
    ]);
    return presentAt(rows, 0);
}

describe("the state of an analysis", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("analysis_state"));
    });
    afterAll(async () => {
        await drop();
    });

    it("makes an active row with no context for a new analysis", async () => {
        (await upsertAnalysis(pool, "new-a1"))._unsafeUnwrap();

        const row = await rowOf(pool, "new-a1");
        expect(row.status).toBe("active");
        expect(row.context).toBeNull();
    });

    it("keeps a stored context at an upsert, and gives only the status", async () => {
        const storedAt = "2026-01-01T00:00:00.000Z";
        await pool.query(
            `INSERT INTO cortex_analysis_state (analysis_id, status, context, created_at, updated_at)
             VALUES ('old-a1', 'active', 'Find the markers of the responders.', $1, $1)`,
            [storedAt],
        );

        (await upsertAnalysis(pool, "old-a1"))._unsafeUnwrap();

        const row = await rowOf(pool, "old-a1");
        expect(row.context).toBe("Find the markers of the responders.");
        expect(row.created_at).toBe(storedAt);
        expect(row.updated_at).not.toBe(storedAt);
        expect((await loadAnalysisStatus(pool, "old-a1"))._unsafeUnwrap()).toStrictEqual({ status: "active" });
        expect((await loadAnalysisStatus(pool, "absent-a1"))._unsafeUnwrap()).toBeNull();
    });
});
