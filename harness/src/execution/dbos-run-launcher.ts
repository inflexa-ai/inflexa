/**
 * DBOS realization of `RunLauncher` — the single production adapter,
 * shared by every embedder. Host-neutral: it references only DBOS and the OTel
 * API, which the harness already depends on, so it ships in the harness.
 *
 * `launchWith` enqueues the run in the transaction that writes its rows, thus a run and its
 * workflow exist together or not at all. The enqueue goes through a `DBOSClient`, which keeps the
 * run out of the children of a workflow whose step launches it.
 *
 * A launch detaches the run from the caller's trace. The caller is a chat request
 * (or another short-lived operation) whose span ends in milliseconds while the
 * run lasts hours, and an enqueued run starts on the dispatch loop of the queue, in no trace of the
 * launch. So the launch records a root span of its own, and joins the traces by a span link back to
 * the originating span plus `inflexa.run_id` on both sides. A launch that commits and starts nothing
 * records no span. With no TracerProvider registered every call here is a no-op on the API's non-recording span.
 */

import { DBOS, type DBOSClient } from "@dbos-inc/dbos-sdk";
import { context, isSpanContextValid, ROOT_CONTEXT, trace, type Link } from "@opentelemetry/api";
import { err, ResultAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import { createNoopLogger } from "../lib/console-logger.js";
import { tryMutation, withTransaction, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { dbosClientFor } from "./dbos-workflow-purger.js";
import { RUN_END_WORKFLOW, runEndIdOf, type LaunchOptions, type RunLauncher } from "./run-launcher.js";

/** Attribute carrying the run id on the originating span and on the run's root span. */
export const ATTR_INFLEXA_RUN_ID = "inflexa.run_id";

/** The queue of the runs. It has no limit, thus a run waits only for the poll of the queue. */
export const RUN_QUEUE = "analysis-runs";

/**
 * The queue of the ends of paused runs. An operator can limit the queue of the runs, and a paused run holds its place there
 * until its end. Thus an end that waited in that queue could wait for itself.
 */
const RUN_END_QUEUE = "analysis-run-ends";

/** DBOS sends no notification for an enqueue, thus the poll sets the delay from an approval to the start of its run. */
const RUN_POLL_MS = 200;

const TRACER_NAME = "inflexa.harness.run-launcher";

/** The run runs the code of this version, the same as a start in this process. */
function enqueueOptions(workflow: { readonly name: string }, opts: LaunchOptions): Parameters<DBOSClient["enqueue"]>[0] {
    return {
        workflowName: workflow.name,
        queueName: opts.place?.queue.name ?? RUN_QUEUE,
        queuePartitionKey: opts.place?.partitionKey,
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

    // The limits of these queues belong to the operator, thus the launcher writes only their poll.
    const registerRunQueue = async (client: DBOSClient, name: string): Promise<void> => {
        const queue = await client.registerQueue(name, { onConflict: "never_update" });
        await queue.setMinPollingIntervalMs(RUN_POLL_MS);
    };

    /** Register a queue one time for each launcher. A failed registration runs again at the next launch. */
    const registerQueue = (client: DBOSClient, name: string, workerConcurrency?: number): Promise<unknown> => {
        const known = registered.get(name);
        if (known !== undefined) return known;
        const registering = (
            workerConcurrency === undefined
                ? registerRunQueue(client, name)
                : client.registerQueue(name, { workerConcurrency, partitionWorkerConcurrency: 1, onConflict: "always_update" })
        ).catch((cause: unknown) => {
            registered.delete(name);
            throw cause;
        });
        registered.set(name, registering);
        return registering;
    };

    return {
        launchWith: <I, E>(
            workflow: (input: I) => Promise<unknown>,
            opts: LaunchOptions,
            write: (client: TransactionQuerier) => ResultAsync<I | null, E>,
        ): ResultAsync<boolean, E | DbError> => {
            const startTime = Date.now();
            const launched = new ResultAsync<boolean, E | DbError>(
                (async () => {
                    // The registration takes a connection of its own, thus it comes before the transaction holds one.
                    const prepared = await tryMutation("runLauncher.prepare", async () => {
                        const client = await dbosClientFor(deps.pool, logger);
                        await registerQueue(client, opts.place?.queue.name ?? RUN_QUEUE, opts.place?.queue.workerConcurrency);
                        if (opts.endsRunId !== undefined) await registerQueue(client, RUN_END_QUEUE);
                        return client;
                    });
                    if (prepared.isErr()) return err(prepared.error);
                    return withTransaction<boolean, E | DbError>(deps.pool, "runLauncher.launchWith", (client) =>
                        write(client).andThen((input) =>
                            tryMutation("runLauncher.enqueue", async () => {
                                if (input === null) return false;
                                // SAFETY: `withTransaction` opened the client on `deps.pool`, a `Pool` of `pg`, thus it is a `PoolClient`.
                                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
                                const transaction = client as PoolClient;
                                if (opts.endsRunId !== undefined) {
                                    const end = { workflowId: runEndIdOf(opts.endsRunId) };
                                    await prepared.value.enqueueInTransaction(
                                        transaction,
                                        { ...enqueueOptions({ name: RUN_END_WORKFLOW }, end), queueName: RUN_END_QUEUE, workflowIDReusePolicy: "reject" },
                                        opts.endsRunId,
                                        opts.workflowId,
                                    );
                                }
                                await prepared.value.enqueueInTransaction(
                                    transaction,
                                    // An existing workflow under the id has the input of a different launch, and it does not run again.
                                    { ...enqueueOptions(workflow, opts), workflowIDReusePolicy: "reject" },
                                    input,
                                );
                                return true;
                            }),
                        ),
                    );
                })(),
            );
            const record = (): void => recordLaunchSpan(opts.workflowId, startTime);
            return launched.andTee((started) => (started ? record() : undefined)).orTee(record);
        },
    };
}

/** Record the root span of a launch, and join it with the trace of the caller. */
function recordLaunchSpan(runId: string, startTime: number): void {
    const originating = trace.getSpan(context.active());
    const links: Link[] = [];
    if (originating !== undefined && isSpanContextValid(originating.spanContext())) {
        originating.setAttribute(ATTR_INFLEXA_RUN_ID, runId);
        links.push({ context: originating.spanContext() });
    }
    trace
        .getTracer(TRACER_NAME)
        .startSpan("launch run", { links, startTime, attributes: { [ATTR_INFLEXA_RUN_ID]: runId } }, ROOT_CONTEXT)
        .end();
}
