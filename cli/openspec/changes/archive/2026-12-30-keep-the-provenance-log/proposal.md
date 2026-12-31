# Proposal

## Why

The CLI keeps one provenance document for each analysis, and each flush replaces it. Thus the CLI has no history that a person can prove. The recorder of the harness makes signed entries for an append-only log and needs a host that stores them. The CLI has no such store (inflexa#1108).

## What Changes

- A migration adds the tables of an RFC 6962 log to `agent.db`: the log, its leaves, its tree hashes, its signed checkpoints, the salts of its subjects, and the signed entries. A table for the newest snapshot document of each analysis comes with them.
- Triggers refuse a change, a removal, and a replacement of a row of the log, except for an erase.
- The append of a `redact` erases an analysis: its entries, its id in the log, and its salt go away, and then its row in `analyses` with its snapshot document. The tree stays valid. A foreign key refuses the delete of an analysis before its erase.
- A new store gives the recorder of the harness its four functions: the origin, the append, the read, and the document of a snapshot.
- A flush writes each commit so far to the disk, thus a loss of power cannot take it back. Only the append of the log uses it. A database with no WAL, or a volume that refuses the flush or the order of the writes, gets an error and never a success.
- `@inflexa-ai/tlog` becomes a direct dependency. It is in the install already, through the kernel.

Nothing calls the store. The provenance of today keeps its work, and no person sees a change. No origin is signed before a later change connects the recorder.

A database that got the migration does not go back to an older CLI. A CLI that has the schema guard stops with its message. The latest release (v0.29.8) does not have the guard. Thus a release with the guard must come before the release with this migration.

## Capabilities

### New Capabilities

- `prov-log`: the append-only, signed log of the provenance entries of one database, and what its store gives to the recorder.

### Modified Capabilities

- `sqlite-connection`: a sixth PRAGMA on each connection, and a flush of the commits that outlives a loss of power.
- `data-model-storage`: one more index.

## Impact

- `src/db/`: the migration, the reads and the writes of the log, and the flush of the commits.
- `src/lib/fs.ts`: the flush of one file to the disk, with `F_FULLFSYNC` on macOS. No code of today calls it.
- `src/modules/prov/log_store.ts`: the store.
- `package.json`: the dependency.
- Not in this change: the call of the erase from the delete of an analysis, the connection of the recorder, the removal of the old columns, the keys, the export, the sync, and the second file that finds a rollback.
