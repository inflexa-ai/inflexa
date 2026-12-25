/**
 * The workflow that ends the work of a paused run after its retry ended the row. The transaction of the retry enqueues it
 * (`run-launcher.ts`) under one id for each ended run, thus the end has one execution, and DBOS continues it after a crash.
 * It is no child of the retry, thus a stop of the retry does not cancel it.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";

import type { EndRetriedRun } from "./run-canceler.js";
import { RUN_END_WORKFLOW } from "./run-launcher.js";

const END_RETRY = { retriesAllowed: true, maxAttempts: 5, intervalSeconds: 1, backoffRate: 2 } as const;

/** Register the workflow. Call it before the launch of DBOS. */
export function registerEndRetriedRun(endRetriedRun: EndRetriedRun): void {
    DBOS.registerWorkflow(
        (runId: string, retryId: string): Promise<void> => DBOS.runStep(() => endRetriedRun(runId, retryId), { name: "end-retried-run", ...END_RETRY }),
        { name: RUN_END_WORKFLOW },
    );
}
