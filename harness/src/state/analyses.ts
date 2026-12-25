/**
 * `cortex_analysis_state` operations — analysis lifecycle.
 */

import type { ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";

/**
 * Make an active `cortex_analysis_state` row for `resourceId`, or set `updated_at` of the existing row.
 *
 * The statement names no `context` column, thus a stored text stays.
 *
 * User identity is derived from the ambient credential's JWT `sub` claim
 * at request time — not persisted in this table.
 */
export function upsertAnalysis(pool: Querier, resourceId: string): ResultAsync<void, DbError> {
    const now = new Date().toISOString();
    return tryMutation("analyses.upsertAnalysis", async () => {
        await pool.query({
            text: `INSERT INTO cortex_analysis_state
            (analysis_id, status, created_at, updated_at)
            VALUES ($1, 'active', $2, $3)
            ON CONFLICT (analysis_id) DO UPDATE SET
              updated_at = EXCLUDED.updated_at`,
            values: [resourceId, now, now],
        });
    });
}

/**
 * Ensure a `cortex_analysis_state` row exists for `resourceId`. An existing row does not change.
 */
export function ensureAnalysisState(pool: TransactionQuerier, resourceId: string): ResultAsync<void, DbError> {
    const now = new Date().toISOString();
    return tryMutation("analyses.ensureAnalysisState", async () => {
        await pool.query({
            text: `INSERT INTO cortex_analysis_state
            (analysis_id, status, created_at, updated_at)
            VALUES ($1, 'active', $2, $3)
            ON CONFLICT (analysis_id) DO NOTHING`,
            values: [resourceId, now, now],
        });
    });
}

export function loadAnalysisStatus(pool: Querier, resourceId: string): ResultAsync<{ status: string } | null, DbError> {
    return tryQuery("analyses.loadAnalysisStatus", async () => {
        const result = await pool.query<{ status: string }>({
            text: "SELECT status FROM cortex_analysis_state WHERE analysis_id = $1",
            values: [resourceId],
        });
        const row = result.rows[0];
        if (!row) return null;
        return { status: row.status };
    });
}
