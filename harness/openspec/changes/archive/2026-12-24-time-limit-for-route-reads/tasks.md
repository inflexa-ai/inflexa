# Tasks

- [x] 1.1 The red tests over the real database: a slow read ends, the pool serves the next caller, no limit stays on a connection, a write and a transaction are refused
- [x] 1.2 `createReadPool` in `lib/storage.ts`, and its export
- [x] 1.3 The mean of 300 `SELECT 1`, with the pool and with the handle: less than 5 ms more for each read
