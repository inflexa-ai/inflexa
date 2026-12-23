/**
 * A run launcher with no DBOS engine. `launchWith` commits the rows of the caller in a real transaction and records the
 * start in place of the enqueue, thus a test reads the rows of a launch as a host leaves them.
 */

import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import type { RunLauncher } from "../../execution/run-launcher.js";
import { withTransaction, type Connectable, type DbError } from "../../lib/db-result.js";

export type RecordedLaunch = { readonly workflowId: string; readonly input: unknown; readonly atMs: number };

/** The refusal of the enqueue of a launcher with `failsToStart`. */
export const START_REFUSED: DbError = { type: "mutation_failed", op: "runLauncher.enqueue", cause: new Error("launch boom") };

/** A commit whose answer did not arrive. The server can complete it. */
export const COMMIT_UNANSWERED: DbError = { type: "connection_failed", op: "test.launchWith:commit", cause: new Error("the connection closed") };

/** The `endDeadRun` of a launch whose plan has no dead run. */
export const noDeadRun = (): Promise<boolean> => Promise.resolve(false);

export type RecordingLauncher = { readonly runLauncher: RunLauncher; readonly launches: RecordedLaunch[] };

/**
 * `failsToStart` refuses the enqueue, thus the transaction rolls back. `losesTheAnswer` commits, and then gives the
 * failure of a commit whose answer did not arrive.
 */
export function recordingRunLauncher(pool: Connectable, opts: { failsToStart?: boolean; losesTheAnswer?: boolean } = {}): RecordingLauncher {
    const launches: RecordedLaunch[] = [];
    const runLauncher: RunLauncher = {
        launch: () => Promise.reject(new Error("a run starts with its row")),
        launchWith: (_workflow, { workflowId }, write) =>
            withTransaction(pool, "test.launchWith", (client) =>
                write(client).andThen((input): ResultAsync<boolean, DbError> => {
                    if (input === null) return okAsync(false);
                    if (opts.failsToStart === true) return errAsync(START_REFUSED);
                    launches.push({ workflowId, input, atMs: Date.now() });
                    return okAsync(true);
                }),
            ).andThen((started): ResultAsync<boolean, DbError> => (opts.losesTheAnswer === true ? errAsync(COMMIT_UNANSWERED) : okAsync(started))),
    };
    return { runLauncher, launches };
}
