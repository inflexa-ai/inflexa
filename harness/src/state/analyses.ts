/**
 * `cortex_analysis_state` operations — analysis lifecycle.
 */

import type { ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";

/**
 * Upsert a cortex_analysis_state row.
 *
 * The seed endpoint is called repeatedly; this function handles both the
 * initial INSERT and subsequent UPDATEs by writing ALL mutable fields on
 * every call. Re-upserts replace `context` wholesale.
 *
 * User identity is derived from the ambient credential's JWT `sub` claim
 * at request time — not persisted in this table.
 */
export function upsertAnalysis(pool: Querier, resourceId: string, context: string | null): ResultAsync<void, DbError> {
    const now = new Date().toISOString();
    return tryMutation("analyses.upsertAnalysis", async () => {
        await pool.query({
            text: `INSERT INTO cortex_analysis_state
            (analysis_id, status, context, created_at, updated_at)
            VALUES ($1, 'active', $2, $3, $4)
            ON CONFLICT (analysis_id) DO UPDATE SET
              context = EXCLUDED.context,
              updated_at = EXCLUDED.updated_at`,
            values: [resourceId, context ?? null, now, now],
        });
    });
}

/**
 * Ensure a `cortex_analysis_state` row exists for `resourceId` without overwriting an existing row. Allows a caller that
 * has no context to persist plans and runs.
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

export function loadAnalysisStatus(pool: Querier, resourceId: string): ResultAsync<{ status: string; context: string | null } | null, DbError> {
    return tryQuery("analyses.loadAnalysisStatus", async () => {
        const result = await pool.query<{ status: string; context: string | null }>({
            text: "SELECT status, context FROM cortex_analysis_state WHERE analysis_id = $1",
            values: [resourceId],
        });
        const row = result.rows[0];
        if (!row) return null;
        return { status: row.status, context: row.context ?? null };
    });
}
