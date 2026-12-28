import type { ResultAsync } from "neverthrow";

import { withTransaction, type Connectable, type DbError } from "../../lib/db-result.js";
import { completeEmptyIndexRootProfile, type IndexRootProfileEmptyCompletion } from "../index-root-profiles.js";

/** Complete an index root with no file to describe, in a transaction of its own. */
export function completeEmpty(
    pool: Connectable,
    indexRootId: string,
    keepsNotes = false,
    outputFolders: readonly string[] = [],
): ResultAsync<IndexRootProfileEmptyCompletion, DbError> {
    return withTransaction(pool, "test.completeEmpty", (client) => completeEmptyIndexRootProfile(client, indexRootId, { keepsNotes, outputFolders }));
}
