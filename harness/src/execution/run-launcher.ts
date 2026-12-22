/**
 * RunLauncher — the durability-engine launch seam.
 *
 * Async-edge tools such as `execute_analysis` start durable runs but
 * must not reach the durability engine directly — that engine is quarantined
 * out of tools and the loop. This seam is the one capability they need: start a
 * registered workflow under a caller-chosen id.
 *
 * The workflow itself stays injected — it is the registered-workflow function
 * reference, typed `(input) => Promise<result>`; the launcher only owns the
 * start/await/cancel mechanics around it.
 */

export type LaunchOptions = {
    /** Caller-chosen durable workflow id (e.g. the runId). */
    readonly workflowId: string;
    /**
     * The token of the dispatch, for a launch of a run row. The launch then keeps a launch intent until the workflow
     * exists, and the next boot of this executor starts the run when the process stops before that. Work with no run
     * row, for example a data profile, gives none.
     */
    readonly dispatchToken?: string;
};

/**
 * The run row refused the launch: the run is not `running`, or a newer dispatch holds it. This dispatch started no
 * workflow and never will, thus the caller must revoke the session that it holds.
 */
export class LaunchRefusedError extends Error {
    constructor(runId: string) {
        super(`the dispatch no longer holds the run ${runId}`);
        this.name = "LaunchRefusedError";
    }
}

export type RunLauncher = {
    /** Fire-and-forget: resolves once the run is durably started. */
    launch<I>(workflow: (input: I) => Promise<unknown>, opts: LaunchOptions, input: I): Promise<void>;
};
