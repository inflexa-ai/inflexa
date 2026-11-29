/**
 * The rows of the background calls. A row of the class `memory` belongs to one incarnation of one process, and a
 * lease that the work renews keeps it live.
 */

/**
 * The sweep: a live in-memory call with no process becomes `interrupted`. A call has no process when it is of this
 * executor and of an earlier incarnation (a restart), or when its lease expired (a process that never comes back).
 * The partial index on `state = 'running'` serves it, thus its cost grows with the live calls and not with the history.
 */
export const SWEEP_INTERRUPTED_SQL = `UPDATE cortex_background_calls SET state = 'interrupted', ended_reason = 'process', ended_at = clock_timestamp()
  WHERE state = 'running' AND class = 'memory'
    AND ((executor_id = $1 AND incarnation <> $2) OR lease_expires_at < clock_timestamp())
  RETURNING call_id, short_id, thread_id, tool`;
