/** What a ledger row says about the age of its stored profile, for each reader of a profile. */

import type { DataProfileLifecycleStatus } from "../contracts/data-profile.js";

/**
 * Each reason that a stored result may not describe the current files, from the ledger row alone: an attempt runs, or
 * the last attempt failed, over a result that an earlier attempt stored. A changed input set is not a reason, because
 * the embedder that changes the files starts the next profile.
 */
export function profileStaleReasons(row: { readonly status: DataProfileLifecycleStatus; readonly error: string | null }): string[] {
    const reasons: string[] = [];
    if (row.status === "running" || row.status === "pending") {
        reasons.push("a re-profile is in progress — this is the previous profile");
    }
    if (row.status === "failed") {
        reasons.push(`the most recent profiling attempt failed (${row.error ?? "no reason recorded"}) — this is the previous profile`);
    }
    return reasons;
}
