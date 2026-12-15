# Tasks

## 1. Tests first

- [ ] 1.1 A parquet fixture whose decode passes 400 MiB, and a test that its decode fails with `out_of_memory` and the next decode gives rows
- [ ] 1.2 A PDF whose page content decompresses past 400 MiB, and a test that its text read fails with `out_of_memory` and the host continues
- [ ] 1.3 A gzip start that decompresses past 400 MiB, and a test that its decode fails with `out_of_memory`
- [ ] 1.4 A test that two small decodes run in one decode worker, and that a decode after a failure runs in a new one
- [ ] 1.5 A test that a decode worker sees no environment variable of the host
- [ ] 1.6 A test under Node of the built entry, and a test of a Bun executable that embeds the entry

## 2. The decode worker

- [ ] 2.1 `lib/host-workers.ts`: the pool of decode workers, one for each slot, reused after an answer, ended after each other outcome
- [ ] 2.2 The exit map: `SIGKILL` not sent by the host is `out_of_memory`, the deadline is `timed_out`, the cancel is `aborted`, each other exit is `crashed`
- [ ] 2.3 `tools/script/codemode-worker.ts`: the decode role, the memory thread, and the VM role
- [ ] 2.4 The copy of an entry inside a Bun executable
- [ ] 2.5 Delete `transfer`, `heapMib`, and `workerLimits` of a decode; rename `transferable` to `ownBuffer`, and update its callers

## 3. Callers and findings

- [ ] 3.1 `web_fetch` reads a PDF through the `pdf-text` task
- [ ] 3.2 `read_table` past the cell budget gives the rows that fit with a `note`; test first, through the tool
- [ ] 3.3 The doc comments and `CLAUDE.md` that name a decode thread
- [ ] 3.4 The latency of a small decode before and after, under Node and Bun, in the report
- [ ] 3.5 The Purpose of `host-memory-bounds` at sync
