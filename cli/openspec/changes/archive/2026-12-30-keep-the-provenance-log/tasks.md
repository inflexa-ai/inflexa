# Tasks

## 1. The database

- [x] 1.1 Add the migration with the seven tables, their constraints, and their triggers. Verify with `src/db/test/prov_log_schema.test.ts`: the six log tables refuse an update, a delete, and a replacement through each unique key. The leaves and the hashes refuse a hole. The table of the documents permits a replacement, and the delete of an analysis deletes its document
- [x] 1.4 Add the erase to the triggers and to `appendProvLog`. Verify with `src/db/test/prov_log_schema.test.ts`: each row that an erase removes or keeps, each refusal with no `redact`, a log with an older log beside it, and the delete of an analysis before its erase
- [x] 1.2 Add `flushCommits` and `PRAGMA checkpoint_fullfsync`. Verify with `src/db/test/util.test.ts`: a WAL file that does not open, a database with no WAL, a database file that is a link, and the values of the PRAGMAs. Verify the full flush of macOS, its barrier, and the path of its library with `src/lib/test/fs.test.ts`
- [x] 1.3 Add the reads and the writes of the log. Verify that the typecheck passes and that the plan of each read uses an index

## 2. The store

- [x] 2.1 Add `@inflexa-ai/tlog` 0.1.0 to `package.json`. Verify that the lockfile changes by the direct dependency only
- [x] 2.2 Add `createProvLogStore` with `originOf`, `append`, `read`, and `writeDocument`. Verify with `src/modules/prov/test/log_store.test.ts`: each scenario of `prov-log`, and the same calls to the in-memory log of the kernel
- [x] 2.3 Verify the append with two processes: each entry has one leaf, and each checkpoint is a start of the newest one

## 3. The proof

- [x] 3.1 Build a binary of main without the migration, and run it against a database with the migration. Verify that it stops with the message of the guard
- [x] 3.2 Measure the append with 1 and with 64 entries at 0 and at 100,000 leaves. Write the numbers into the design
