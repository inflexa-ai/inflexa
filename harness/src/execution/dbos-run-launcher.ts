/**
 * DBOS realization of `RunLauncher` — the single production adapter,
 * shared by every embedder. Host-neutral: it references only DBOS and the OTel
 * API, which the harness already depends on, so it ships in the harness.
 *
 * `launchWith` enqueues the run in the transaction that writes its rows, thus a run and its
 * workflow exist together or not at all. `launch` starts work that has no row of its own to
 * commit with, for example a data profile. Outside a workflow it starts with
 * `DBOS.startWorkflow`. DBOS refuses a start from a step, thus inside a workflow it enqueues
 * through a `DBOSClient`, which keeps the work out of the children of the caller. DBOS gives back
 * the existing workflow for an id that it holds, thus a second `launch` of one id starts nothing.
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
import { context, isSpanContextValid, ROOT_CONTEXT, trace, type Link, type Span } from "@opentelemetry/api";
import { err, ResultAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import { createNoopLogger } from "../lib/console-logger.js";
import { tryMutation, withTransaction, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { dbosClientFor } from "./dbos-workflow-purger.js";
import type { LaunchOptions, LaunchQueue, RunLauncher } from "./run-launcher.js";

/** Attribute carrying the run id on the originating span and on the run's root span. */
export const ATTR_INFLEXA_RUN_ID = "inflexa.run_id";

/** The queue of the runs. It has no limit, thus a run waits only for the poll of the queue. */
export const RUN_QUEUE = "analysis-runs";

/** DBOS sends no notification for an enqueue, thus the poll sets the delay from an approval to the start of its run. */
const RUN_POLL_MS = 200;

const TRACER_NAME = "inflexa.harness.run-launcher";

/** The run runs the code of this version, the same as a start in this process. */
function enqueueOptions(workflow: { readonly name: string }, opts: LaunchOptions): Parameters<DBOSClient["enqueue"]>[0] {
    return {
        workflowName: workflow.name,
        queueName: opts.queue?.name ?? RUN_QUEUE,
        workflowID: opts.workflowId,
        appVersion: DBOS.applicationVersion,
        priority: opts.priority,
    };
}

export type DbosRunLauncherDeps = {
    /** A pool onto the system database of the engine: the same database that the application pool holds. */
    readonly pool: Pool;
    readonly logger?: Logger;
};

export function createDbosRunLauncher(deps: DbosRunLauncherDeps): RunLauncher {
    const logger = (deps.logger ?? createNoopLogger()).named("run-launcher");
    const registered = new Map<string, Promise<unknown>>();

    // The limits of the queue of the runs belong to the operator, thus the launcher writes only the poll of that queue.
    const registerRunQueue = async (client: DBOSClient): Promise<void> => {
        const queue = await client.registerQueue(RUN_QUEUE, { onConflict: "never_update" });
        await queue.setMinPollingIntervalMs(RUN_POLL_MS);
    };

    /** Register the queue of a launch one time for each launcher. A failed registration runs again at the next launch. */
    const registerQueue = (client: DBOSClient, queue: LaunchQueue | undefined): Promise<unknown> => {
        const name = queue?.name ?? RUN_QUEUE;
        const known = registered.get(name);
        if (known !== undefined) return known;
        const registering = (
            queue === undefined
                ? registerRunQueue(client)
                : client.registerQueue(queue.name, { globalConcurrency: queue.globalConcurrency, onConflict: "always_update" })
        ).catch((cause: unknown) => {
            registered.delete(name);
            throw cause;
        });
        registered.set(name, registering);
        return registering;
    };

    const enqueue = async <I>(workflow: (input: I) => Promise<unknown>, opts: LaunchOptions, input: I): Promise<void> => {
        const client = await dbosClientFor(deps.pool, logger);
        await registerQueue(client, opts.queue);
        await client.enqueue(enqueueOptions(workflow, opts), input);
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

    const inLaunchSpan = async <T>(runId: string, start: (root: Span) => Promise<T>): Promise<T> => {
        const originating = trace.getSpan(context.active());
        const links: Link[] = [];
        if (originating !== undefined && isSpanContextValid(originating.spanContext())) {
            originating.setAttribute(ATTR_INFLEXA_RUN_ID, runId);
            links.push({ context: originating.spanContext() });
        }
        const root = trace.getTracer(TRACER_NAME).startSpan("launch run", { links, attributes: { [ATTR_INFLEXA_RUN_ID]: runId } }, ROOT_CONTEXT);
        try {
            return await start(root);
        } finally {
            root.end();
        }
    };

    return {
        launch: <I>(workflow: (input: I) => Promise<unknown>, opts: LaunchOptions, input: I): Promise<void> =>
            inLaunchSpan(opts.workflowId, async (root) => {
                if (DBOS.isWithinWorkflow()) {
                    // An enqueue in the body makes a child of the caller, and an enqueue in a step makes none. The read of
                    // the status is in the step too, because in the body its checkpoint would hold the input of the run.
                    await DBOS.runStep(() => orExisting(opts.workflowId, workflow.name, () => enqueue(workflow, opts, input)), { name: "run.launch" });
                    return;
                }
                await orExisting(opts.workflowId, workflow.name, () =>
                    context.with(trace.setSpan(ROOT_CONTEXT, root), () => DBOS.startWorkflow(workflow, { workflowID: opts.workflowId })(input)),
                );
            }),
        launchWith: <I, E>(
            workflow: (input: I) => Promise<unknown>,
            opts: LaunchOptions,
            write: (client: TransactionQuerier) => ResultAsync<I | null, E>,
        ): ResultAsync<boolean, E | DbError> =>
            new ResultAsync(
                inLaunchSpan(opts.workflowId, async () => {
                    // The registration takes a connection of its own, thus it comes before the transaction holds one.
                    const prepared = await tryMutation("runLauncher.prepare", async () => {
                        const client = await dbosClientFor(deps.pool, logger);
                        await registerQueue(client, opts.queue);
                        return client;
                    });
                    if (prepared.isErr()) return err(prepared.error);
                    return withTransaction<boolean, E | DbError>(deps.pool, "runLauncher.launchWith", (client) =>
                        write(client).andThen((input) =>
                            tryMutation("runLauncher.enqueue", async () => {
                                if (input === null) return false;
                                // SAFETY: `withTransaction` opened the client on `deps.pool`, a `Pool` of `pg`, thus it is a `PoolClient`.
                                await prepared.value.enqueueInTransaction(
                                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
                                    client as PoolClient,
                                    // An existing workflow under the id has the input of a different launch, and it does not run again.
                                    { ...enqueueOptions(workflow, opts), workflowIDReusePolicy: "reject" },
                                    input,
                                );
                                return true;
                            }),
                        ),
                    );
                }),
            ),
    };
}
