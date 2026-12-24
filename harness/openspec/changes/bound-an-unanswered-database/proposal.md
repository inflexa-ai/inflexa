# Proposal

## Why

When the network to Postgres is lost, or when the server stops in the middle of its work, a statement of the app pool waits with no end. The time limits of the database do not help, because the database applies them itself. The caller hangs, and its connection stays in use. The refresh of the regulatory corpus has the same defect with the servers of FDA and ICH: a server that stops in its answer holds the task, and the task holds a connection and a lock.

## What Changes

- `createPool` finds a lost peer with TCP keepalive.
- `createPool` stops the wait for each statement after 5 minutes, on the side of the client.
- The migrations keep no such limit, because a long migration, and the wait for the migration of another replica, are correct work.
- A transaction whose `ROLLBACK` fails destroys its connection. Before, the pool gave that connection to the next caller.
- A lost connection of the app pool no longer ends the process.
- The migrator and the listener for the signals no longer give a connection with an unknown state back to the pool.
- The refresh of the corpus destroys its connection when the lock or the unlock fails, for the same reason.
- Two refreshes of the corpus at the same time leave one set of chunks for each document.
- Each download of the regulatory corpus has a time limit and a size limit, with the values of `web_fetch`: 120 s, 20 MiB for a PDF, and 5 MiB for a page. A redirect fails.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `postgres-storage-backend`: a statement with no answer ends, and its connection leaves the pool.

## Impact

- Harness: `lib/storage.ts`, `runtime/pools.ts`, `lib/db-result.ts`, `state/init.ts`, `inbox/signals.ts`, `tasks/regulatory-corpus-boot-refresh.ts`, and `lib/regulatory-corpus/`.
- A host that builds its pool with `createPool` gets the limit with no change. A host with its own pool keeps its own values.
- `Connectable` changes: `release` takes an optional flag. A pool of `pg` has it already.
- No migration, no config key, and no change of a body.
- No spec names the readers of the regulatory corpus, thus their limits are in the code and its tests only.
