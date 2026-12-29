import type { ResultAsync } from "neverthrow";

import { withTransaction, type Connectable, type DbError } from "../../lib/db-result.js";
import type { Querier } from "../db.js";
import { completeEmptyIndexRootProfile, readIndexRootProfiles, type IndexRootProfile, type IndexRootProfileEmptyCompletion } from "../index-root-profiles.js";

/** The row of an index root that has none, as a caller that saw no revision gives it. */
const unseen = (indexRootId: string): IndexRootProfile => ({
    indexRootId,
    status: "pending",
    error: null,
    startedAt: null,
    completedAt: null,
    revision: null,
    result: null,
    workflowId: null,
    requested: false,
    wordsWait: false,
});

/** Complete an index root with no file to describe, over the row that it has now, in a transaction of its own. */
export function completeEmpty(
    pool: Querier & Connectable,
    indexRootId: string,
    keepsNotes = false,
    outputFolders: readonly string[] = [],
): ResultAsync<IndexRootProfileEmptyCompletion, DbError> {
    return readIndexRootProfiles(pool, [indexRootId]).andThen(([row]) =>
        withTransaction(pool, "test.completeEmpty", (client) =>
            completeEmptyIndexRootProfile(client, indexRootId, { seen: row ?? unseen(indexRootId), keepsNotes, outputFolders }),
        ),
    );
}
