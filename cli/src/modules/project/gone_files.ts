import { cleanGoneFiles, type CleanGoneFilesDeps } from "@inflexa-ai/harness";
import type { FsError } from "@inflexa-ai/harness/lib/fs-result.js";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { findGoneKeys } from "../../db/primary_query.ts";
import { getLogger } from "../../lib/log.ts";

function readFailed(op: string, cause: unknown): FsError {
    return { type: "read_failed", op: `goneFiles.${op}`, cause };
}

/**
 * Those of `keys` whose file no source holds. The harness deletes what it knows about them, thus each doubt is an error,
 * and never an answer. It asks only about files of a source: on this host, a file of an analysis has words by its path.
 *
 * A file with no row has its identity as its key (`findFileKeys`), and a gone row can hold the identity of a file that is
 * back. Thus a key is gone only when no live row and no record of a staged file has it.
 */
export function goneFileKeys(keys: readonly string[]): Result<string[], FsError> {
    return findGoneKeys(keys)
        .mapErr((cause) => readFailed("read", cause))
        .andThen(({ gone, isSure }) =>
            gone.length > 0 && !isSure ? err(readFailed("read", new Error("the records of a source do not show each file"))) : ok(gone),
        );
}

/** Delete what the harness knows about files that are gone for 30 days. A start of the server calls it, and a failure waits for the next start. */
export async function clearGoneFiles(pool: CleanGoneFilesDeps["pool"]): Promise<void> {
    const cleaned = await cleanGoneFiles(
        { pool, findGoneKeys: (_scope, keys) => new ResultAsync(Promise.resolve(goneFileKeys(keys))) },
        { organizationId: "local" },
    );
    const log = getLogger("server");
    cleaned.match(
        ({ marked, deleted }) => {
            if (marked > 0 || deleted > 0) log.info({ marked, deleted }, "asked for the files that are gone");
        },
        (e) => log.warn({ err: e }, "the files that are gone were not cleaned up, thus what the harness knows about them stays until the next start"),
    );
}
