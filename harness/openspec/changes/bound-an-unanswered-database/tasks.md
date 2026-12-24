# Tasks

## 1. The tests that fail first

- [x] 1.1 The app pool: a statement with no answer fails, and its connection leaves the pool. Keepalive is on
- [x] 1.2 `withTransaction`: the next caller gets a working connection after a statement passed the limit
- [x] 1.3 `initCortexState` waits for the lock of the migrator for longer than the limit
- [x] 1.4 The refresh of the corpus: a failed lock and a failed unlock destroy the connection
- [x] 1.5 The downloads of FDA and ICH: a body past the limit, and a server that stops in its answer

## 2. The change

- [x] 2.1 `createPool` with keepalive and the limit, and the constants in `runtime/pools.ts`
- [x] 2.2 `withTransaction` destroys the connection of a failed `ROLLBACK`
- [x] 2.3 `initCortexState` gives the migrator a client with no limit
- [x] 2.4 `regulatory-corpus-boot-refresh.ts` destroys the connection of a failed lock and of a failed unlock
- [x] 2.5 `downloadDocument` for FDA and ICH
- [x] 2.6 `createPool` listens for a lost connection, and one owner releases the connection of the listener for the signals
- [x] 2.7 A replace of a corpus document takes a lock for the document first

## 3. Proof

- [x] 3.1 The keepalive timer of a real connection on Linux
- [x] 3.2 The documents of the catalog give the same text before and after
