/**
 * DBOS realization of the `RunLauncher` seam — the single production adapter,
 * shared by every embedder. Host-neutral: it references only DBOS and the OTel
 * API, which the harness already depends on, so it ships in the harness.
 *
 * Outside a workflow the launch starts the run with `DBOS.startWorkflow`. A
 * tool call of a chat turn runs inside a step, and DBOS refuses a start or an
 * enqueue from a step. Thus inside a workflow the launch enqueues the run
 * through a `DBOSClient` on the run queue, which no step check covers, and
 * which keeps the run out of the children of the caller. Both paths take the
 * run id as the workflow id, and DBOS gives back the existing workflow for an
 * id that it holds. Thus a second launch of one run id starts nothing. A launch
 * that fails while a workflow of its run id exists resolves, because the run is
 * durably started.
 *
 * A launch with a dispatch token stores a launch intent before the start and deletes it after the start. A process that
 * stops between the two leaves the intent, and `startIntendedRuns` starts the run at the next boot of the executor.
 *
 * A launch detaches the run from the caller's trace. The DBOS workflow span
 * takes the active context as its parent, and the caller is a chat request
 * (or another short-lived operation) whose span ends in milliseconds while the
 * run lasts hours. So the launch opens a root span of its own, runs
 * `startWorkflow` under it, and joins the two traces by a span link back to
 * the originating span plus `inflexa.run_id` on both sides. An enqueued run
 * starts on the dispatch loop of the queue, in no trace of the launch, and
 * `inflexa.run_id` joins it. With no TracerProvider registered every call here
 * is a no-op on the API's non-recording span.
 */

import { DBOS, type DBOSClient } from "@dbos-inc/dbos-sdk";
import { context, isSpanContextValid, ROOT_CONTEXT, trace, type Link } from "@opentelemetry/api";
import type { Pool } from "pg";

import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { deleteLaunchIntent, storeLaunchIntent } from "../state/launch-intents.js";
import { dbosClientFor } from "./dbos-workflow-purger.js";
import { LaunchRefusedError, type LaunchOptions, type RunLauncher } from "./run-launcher.js";

/** Attribute carrying the run id on the originating span and on the run's root span. */
export const ATTR_INFLEXA_RUN_ID = "inflexa.run_id";

/** The queue of a run that a launch inside a workflow enqueues. It has no limit, thus a run waits only for the poll of the queue. */
export const RUN_QUEUE = "analysis-runs";

const TRACER_NAME = "inflexa.harness.run-launcher";

export type DbosRunLauncherDeps = {
    /** A pool onto the system database of the engine: the same database that the application pool holds. */
    readonly pool: Pool;
    readonly logger?: Logger;
};

export function createDbosRunLauncher(deps: DbosRunLauncherDeps): RunLauncher {
    const logger = (deps.logger ?? createNoopLogger()).named("run-launcher");
    let queueRegistered: Promise<unknown> | undefined;

    const registerRunQueue = (client: DBOSClient): Promise<unknown> => {
        queueRegistered ??= client.registerQueue(RUN_QUEUE, { onConflict: "never_update" }).catch((cause: unknown) => {
            queueRegistered = undefined;
            throw cause;
        });
        return queueRegistered;
    };

    const enqueue = async <I>(workflow: (input: I) => Promise<unknown>, opts: LaunchOptions, input: I): Promise<void> => {
        const client = await dbosClientFor(deps.pool, logger);
        await registerRunQueue(client);
        // The run runs the code of this version, the same as a start in this process.
        await client.enqueue({ workflowName: workflow.name, queueName: RUN_QUEUE, workflowID: opts.workflowId, appVersion: DBOS.applicationVersion }, input);
    };

    // An earlier launch of the run id can start the run, and a later launch can then fail for a transient reason.
    // The run is durably started, thus the fault is not a fault of the launch. A workflow of a different name is not the
    // run. A failed read keeps the fault of the start, because the existence of the run is then unknown.
    const runExists = async (workflowId: string, workflowName: string): Promise<boolean> => {
        try {
            const client = await dbosClientFor(deps.pool, logger);
            return (await client.getWorkflow(workflowId))?.workflowName === workflowName;
        } catch (cause) {
            logger.warn("the workflow of a run whose launch failed was not read", { runId: workflowId, ...logger.errorFields(cause) });
            return false;
        }
    };

    const orExisting = async (workflowId: string, workflowName: string, start: () => Promise<unknown>): Promise<void> => {
        try {
            await start();
        } catch (cause) {
            if (!(await runExists(workflowId, workflowName))) throw cause;
        }
    };

    // The store is outside `orExisting`, because a refused dispatch must revoke its session also when a newer dispatch started the run.
    const withIntent = async (opts: LaunchOptions, input: unknown, start: () => Promise<void>): Promise<void> => {
        const { workflowId: runId, dispatchToken } = opts;
        if (dispatchToken === undefined) return start();
        const stored = unwrapOrThrow(await storeLaunchIntent(deps.pool, { runId, dispatchToken, executorId: DBOS.executorID, input }));
        if (!stored) throw new LaunchRefusedError(runId);
        await start();
        // An intent that stays costs one read of the next boot, which finds the workflow and deletes the intent.
        const deleted = await deleteLaunchIntent(deps.pool, { runId, dispatchToken });
        if (deleted.isErr()) logger.warn("the launch intent of a started run was not deleted", { runId, ...logger.errorFields(deleted.error) });
    };

    return {
        async launch<I>(workflow: (input: I) => Promise<unknown>, opts: LaunchOptions, input: I): Promise<void> {
            const originating = trace.getSpan(context.active());
            const links: Link[] = [];
            if (originating !== undefined && isSpanContextValid(originating.spanContext())) {
                originating.setAttribute(ATTR_INFLEXA_RUN_ID, opts.workflowId);
                links.push({ context: originating.spanContext() });
            }
            const root = trace.getTracer(TRACER_NAME).startSpan("launch run", { links, attributes: { [ATTR_INFLEXA_RUN_ID]: opts.workflowId } }, ROOT_CONTEXT);
            try {
                if (DBOS.isWithinWorkflow()) {
                    // An enqueue in the body makes a child of the caller, and an enqueue in a step makes none. The read of
                    // the status is in the step too, because in the body its checkpoint would hold the input of the run.
                    await DBOS.runStep(() => withIntent(opts, input, () => orExisting(opts.workflowId, workflow.name, () => enqueue(workflow, opts, input))), {
                        name: "run.launch",
                    });
                    return;
                }
                await withIntent(opts, input, () =>
                    orExisting(opts.workflowId, workflow.name, () =>
                        context.with(trace.setSpan(ROOT_CONTEXT, root), () => DBOS.startWorkflow(workflow, { workflowID: opts.workflowId })(input)),
                    ),
                );
            } finally {
                root.end();
            }
        },
    };
}
