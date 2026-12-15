# Tasks

## 1. Tests first

- [x] 1.1 A parquet fixture whose decode passes 512 MiB, and a test that its decode fails with `out_of_memory` and the next decode gives rows
- [x] 1.2 A PDF whose page content decompresses past 512 MiB, and a test that its text read fails with `out_of_memory` and the host continues
- [x] 1.3 A gzip start that decompresses past 512 MiB, and a test that its decode fails with `out_of_memory`
- [x] 1.4 A test that two small decodes run in one decode worker, and that a decode after a failure runs in a new one
- [x] 1.5 A test that a decode worker sees no environment variable of the host
- [x] 1.6 A test under Node of the built entry, and a test of a Bun executable that embeds the entry

## 2. The decode worker

- [x] 2.1 `lib/host-workers.ts`: the pool of decode workers, one for each slot, reused after an answer, ended after each other outcome
- [x] 2.2 The exit map: `SIGKILL` not sent by the host is `out_of_memory`, the deadline is `timed_out`, the cancel is `aborted`, each other exit is `crashed`
- [x] 2.3 `tools/script/codemode-worker.ts`: the decode role, the memory thread, and the VM role
- [x] 2.4 The copy of an entry inside a Bun executable
- [x] 2.5 Delete `transfer`, `heapMib`, and `workerLimits` of a decode; rename `transferable` to `ownBuffer`, and update its callers

## 3. Callers and findings

- [x] 3.1 `web_fetch` reads a PDF through the `pdf-text` task
- [x] 3.2 `read_table` past the cell budget gives the rows that fit with a `note`; test first, through the tool
- [x] 3.3 The doc comments and `CLAUDE.md` that name a decode thread
- [x] 3.4 The latency of a small decode before and after, under Node and Bun, in the report
- [x] 3.5 The Purpose of `host-memory-bounds` at sync
