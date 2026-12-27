/** The cleanup of what the harness knows about files that the host no longer has (file-key spec). */

import { err, ok, ResultAsync, type Result } from "neverthrow";

import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable, DbError } from "../lib/db-result.js";
import type { FsError } from "../lib/fs-result.js";
import type { Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import { recordGoneAnswer, readUnlistedKeys } from "../state/gone-files.js";
import type { FindGoneKeys } from "../workspace/host-files.js";

export type CleanGoneFilesDeps = {
    readonly pool: Querier & Connectable;
    readonly findGoneKeys: FindGoneKeys;
    readonly logger?: Logger;
};

/** `marked`: the keys that the host calls gone for the first time. `deleted`: the keys whose words and download row went. */
export type CleanedGoneFiles = { readonly marked: number; readonly deleted: number };

/**
 * Ask the host about each key that has words or a download row and that no index root lists. A key that is gone gets a
 * mark, and what the harness knows about it goes when the host says it again after 30 days. The regions of a file stay.
 *
 * A host calls it for each organization, for example one time a day.
 */
export function cleanGoneFiles(
    { pool, findGoneKeys, logger = createNoopLogger() }: CleanGoneFilesDeps,
    scope: { readonly organizationId: string },
): ResultAsync<CleanedGoneFiles, DbError | FsError> {
    const clean = async (): Promise<Result<CleanedGoneFiles, DbError | FsError>> => {
        let marked = 0;
        let deleted = 0;
        let after: string | null = null;
        for (;;) {
            const page: Result<string[], DbError> = await readUnlistedKeys(pool, after);
            if (page.isErr()) return err(page.error);
            const keys = page.value;
            const last = keys.at(-1);
            if (last === undefined) break;
            const gone = await findGoneKeys(scope, keys);
            if (gone.isErr()) return err(gone.error);
            const recorded = await recordGoneAnswer(pool, scope.organizationId, { asked: keys, gone: gone.value });
            if (recorded.isErr()) return err(recorded.error);
            marked += recorded.value.marked;
            deleted += recorded.value.deleted;
            after = last;
        }
        logger.named("gone-files").info("the keys with no listed file were asked for", { ...scope, marked, deleted });
        return ok({ marked, deleted });
    };
    return new ResultAsync(clean());
}
