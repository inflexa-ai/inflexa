/**
 * The start of a registered workflow under an id that the caller chooses. The tools and the loop do not import the
 * durability engine, thus they start a run through this interface.
 */

import type { ResultAsync } from "neverthrow";

import type { DbError, TransactionQuerier } from "../lib/db-result.js";

export type LaunchOptions = {
    /** Caller-chosen durable workflow id (e.g. the runId). */
    readonly workflowId: string;
    /** The queue of the workflow. Absent: the queue of the runs, whose limits belong to the operator. */
    readonly queue?: LaunchQueue;
    /** The place in the queue, 0 to 2,147,483,647. The lowest number starts first, and an absent priority is 0. */
    readonly priority?: number;
};

/** A queue whose limit belongs to the host: the launcher writes it over a limit that the queue has. */
export type LaunchQueue = {
    readonly name: string;
    /** How many workflows of the queue run at one time, in all replicas. */
    readonly globalConcurrency: number;
};

export type RunLauncher = {
    /** Fire-and-forget: resolves once the run is durably started. */
    launch<I>(workflow: (input: I) => Promise<unknown>, opts: LaunchOptions, input: I): Promise<void>;
    /**
     * Commit the rows of `write` and the start of the workflow in one transaction. `write` gives the input of the
     * workflow, or `null` to commit its rows with no start. The result says if the workflow started. An `err` of `write` or of the enqueue leaves neither the rows nor the workflow. An `err` of the commit
     * can come after the server committed, thus the caller reads its own row before it treats the launch as failed.
     */
    launchWith<I, E>(
        workflow: (input: I) => Promise<unknown>,
        opts: LaunchOptions,
        write: (client: TransactionQuerier) => ResultAsync<I | null, E>,
    ): ResultAsync<boolean, E | DbError>;
};
