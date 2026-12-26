/**
 * The workflow that ends the work of a paused run after its retry ended the row. The transaction of the retry enqueues it
 * (`run-launcher.ts`) under one id for each ended run, thus the end has one execution, and DBOS continues it after a crash.
 * It is no child of the retry, thus a stop of the retry does not cancel it.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";

import { runOutside } from "../background/promote.js";
import type { EndRetriedRun } from "./run-canceler.js";
import { RUN_END_WORKFLOW } from "./run-launcher.js";

const END_RETRY = { retriesAllowed: true, maxAttempts: 5, intervalSeconds: 1, backoffRate: 2 } as const;

/**
 * Register the workflow. Call it before the launch of DBOS. The body wakes the threads after the step, because DBOS refuses
 * the start of a workflow in a step.
 */
export function registerEndRetriedRun(endRetriedRun: EndRetriedRun, wake: (threadId: string) => Promise<void>): void {
    DBOS.registerWorkflow(
        async (runId: string, retryId: string): Promise<void> => {
            const threadIds = await DBOS.runStep(() => endRetriedRun(runId, retryId), { name: "end-retried-run", ...END_RETRY });
            for (const threadId of threadIds) await runOutside(() => wake(threadId)).catch(() => undefined);
        },
        { name: RUN_END_WORKFLOW },
    );
}
