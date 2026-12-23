import type { Querier } from "../../state/db.js";

/** Set `deleted_at` on one thread row, the state that a stored row of an earlier version can have. */
export async function archiveThreadRow(pool: Querier, threadId: string): Promise<void> {
    await pool.query("UPDATE cortex_analysis_threads SET deleted_at = NOW() WHERE thread_id = $1", [threadId]);
}
