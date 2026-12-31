# The delete of an analysis erases its entries from the provenance log

## Why

The log of a machine holds the entries of each analysis: commands, names of files, models, and persons. A person who deletes an analysis expects that this content goes away. The tables of the log refuse the delete of an analysis that has entries, thus each delete must erase first. This must exist before the CLI starts its log.

## What Changes

- Each delete of an analysis (the delete by a person, and the prune of a dead anchor) appends a signed `redact` to the log, erases the content, and deletes the row of the analysis, in one transaction.
- A table of the deleted analyses says that a cleanup is due. The cleanup writes `agent.db` again (`VACUUM`), because SQLite leaves deleted text in free pages. It runs after each delete and at each start of the server, when that server has no work.
- A write waits up to 60 s for the write lock of the database, in place of 5 s, because the cleanup holds this lock. A wait of more than 10 s has a line in the log of the CLI.
- The first start after the update runs one cleanup, because an earlier CLI can have left text of deleted documents.
- The two callers ask the log before their first step, and the log does the delete and takes it back. When the log cannot take the erase, for example because of a damaged signing key, the delete refuses, in the two modes.
- An entry that comes after the delete gets a `retry`, and it never starts a new chain. A read of a deleted analysis gives a `retry` too.

## Capabilities

### Modified Capabilities

- `prov-log`: the delete of an analysis, the question before it, and the read after it.
- `data-model-storage`: the table of the deleted analyses.
- `sqlite-connection`: the time that a write waits for the write lock.
- `data-model-db-access`: the delete functions.
- `move-backstop`: the prune deletes each analysis in its own transaction.
- `analysis-service`: the question before a delete, and the cleanup after it.

## Impact

- `src/db/`: migration 22, `deleteAnalysis`, `deletePrunedAnchors`, `wipeDeletedText`.
- `src/modules/prov/log_store.ts`: the delete of an analysis beside the append.
- `src/server/routes/analyses.ts`, `src/modules/anchor/backstop.ts`: the callers.
- `src/server/text_cleanup.ts`: the time of the cleanup.
- Not in this change: the removal of the copy `agent.db.pre-14`, which holds the old documents, the signed bundle that a delete with "keep" writes first, the rows of the recorder in Postgres (the harness gives the function), the `successor` of a log, and the start of the log. No entry exists before the start, thus no delete of today loses one.
