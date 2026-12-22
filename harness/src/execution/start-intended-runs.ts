import { DBOS } from "@dbos-inc/dbos-sdk";

import type { RunSession } from "../auth/types.js";
import { deliverNotice } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { Connectable } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { unwrapOrThrow } from "../lib/result.js";
import { claimLaunchIntent, deleteLaunchIntent, failClaimedLaunch, listLaunchIntents } from "../state/launch-intents.js";
import type { RunAuthorizer } from "./run-authorizer.js";
import type { RunLauncher } from "./run-launcher.js";

export type StartIntendedRunsDeps<I> = {
    readonly pool: Querier & Connectable;
    readonly runLauncher: RunLauncher;
    readonly runAuthorizer: RunAuthorizer;
    readonly workflow: (input: I) => Promise<unknown>;
    readonly logger: Logger;
};

/**
 * Start or fail each run whose launch intent this executor wrote and did not delete. The claim comes before the start,
 * because DBOS recovers a chat turn that launched a run, and the rerun of its launch would else take the run between the
 * read and the start. The launch gives no dispatch token, because the intent of the run exists already. A failure for
 * one intent keeps that intent for the next boot. Call it after `DBOS.launch()`.
 */
export async function startIntendedRuns<I extends { readonly runSession: RunSession }>(deps: StartIntendedRunsDeps<I>): Promise<void> {
    const { pool, logger } = deps;
    // The launcher writes this same value into each intent.
    const executorId = DBOS.executorID;
    const intents = await listLaunchIntents(pool, executorId);
    if (intents.isErr()) {
        logger.warn("the launch intents were not read", logger.errorFields(intents.error));
        return;
    }
    for (const { runId, dispatchToken } of intents.value) {
        try {
            const claimed = unwrapOrThrow(await claimLaunchIntent(pool, { runId, dispatchToken, executorId }));
            if (claimed !== null) {
                // SAFETY: only `launch` of the run workflow gives a dispatch token, thus the row holds an input of `workflow` that
                // this package wrote. DBOS recovers the same value from its own table with no validation too.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see the line above
                await startClaimedRun(deps, { runId, dispatchToken }, claimed as I);
            }
            unwrapOrThrow(await deleteLaunchIntent(pool, { runId, dispatchToken }));
        } catch (cause) {
            logger.warn("the launch intent of a run stays for the next boot", { runId, ...logger.errorFields(cause) });
        }
    }
}

async function startClaimedRun<I extends { readonly runSession: RunSession }>(
    deps: StartIntendedRunsDeps<I>,
    run: { readonly runId: string; readonly dispatchToken: string },
    input: I,
): Promise<void> {
    const { runId } = run;
    try {
        await deps.runLauncher.launch(deps.workflow, { workflowId: runId }, input);
        deps.logger.info("started the run of a launch that a stop interrupted", { runId });
    } catch (cause) {
        deps.logger.warn("the run of a launch that a stop interrupted did not start", { runId, ...deps.logger.errorFields(cause) });
        const failed = unwrapOrThrow(await failClaimedLaunch(deps.pool, { ...run, reason: "workflow start failed" }));
        if (failed) await deliverNotice(deps.logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(input.runSession, "workflow-start-failed"));
    }
}
