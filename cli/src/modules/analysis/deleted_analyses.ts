import { ok } from "neverthrow";

import { forgetDeletedAnalyses } from "../../db/primary_mutation.ts";
import { listDeletedAnalyses } from "../../db/primary_query.ts";
import { wipeDeletedText } from "../../db/util.ts";
import { getLogger } from "../../lib/log.ts";

/** How many deleted analyses one cleanup takes. The rest waits for the next one. */
const LIMIT = 10_000;

/**
 * Remove the old text of each deleted analysis from the database files. `false`: it failed, with a WARN. The delete of an analysis
 * writes its row, thus a stop, a full disk, or a database that another process reads leaves it due for the next cleanup. The process
 * does nothing else while the `VACUUM` runs, thus the log has a line before it.
 */
export function clearDeletedAnalyses(): boolean {
    const log = getLogger("server");
    const started = Date.now();
    return listDeletedAnalyses(LIMIT)
        .andThen((due) => {
            if (due.length === 0) return ok(undefined);
            log.info("the removal of the old text of the deleted analyses starts, and the server gives no answer before its end");
            return wipeDeletedText("clearDeletedAnalyses")
                .andThen(() => forgetDeletedAnalyses(due))
                .map(() => log.info({ durationMs: Date.now() - started }, "removed the old text of the deleted analyses"));
        })
        .match(
            () => true,
            (error) => {
                log.warn({ err: error.cause, type: error.type }, "the old text of a deleted analysis stays in the database files until the next cleanup");
                return false;
            },
        );
}
