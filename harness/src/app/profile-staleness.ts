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
        reasons.push("a profile is in progress, and new descriptions come at its end");
    }
    if (row.status === "failed") {
        reasons.push(
            `the last attempt to describe the files failed (${row.error ?? "no reason recorded"}), thus a file with no description has only its facts`,
        );
    }
    return reasons;
}
