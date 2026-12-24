# Proposal

## Why

The app pool bounds the wait for a connection, and it does not bound a query. A read that does not end holds one of the 12 connections, and the client waits with no answer. Some such reads take each connection, and then each other caller of the pool fails. The search after a first listing was such a read: it ran for more than 20 s.

## What Changes

- The harness gives `createReadPool(pool, statementTimeoutMs)`: a handle for the reads of a host over the app pool. The database stops each statement of the handle after the limit.
- The handle only reads. It refuses a write and a transaction.
- The app pool does not change. The migrations, the workflows, and each write keep it with no limit.

## Capabilities

### Modified Capabilities

- `postgres-storage-backend`: a host can bound the time of its reads.

## Impact

- `harness/src/lib/storage.ts`, and one export of the barrel. No migration. A host that does not use the handle sees no change.
