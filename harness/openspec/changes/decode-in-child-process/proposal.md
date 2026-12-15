# Proposal

## Why

A decode of untrusted file content runs in a worker thread with a V8 heap limit. That limit does not bound typed arrays, and Bun does not enforce it, thus a Parquet table, a PDF, or a gzip start can grow the host process past the memory of its container and stop it for each analysis that it serves (issue #1045). The decode must fail alone, and the host must continue.

## What Changes

- Each decode of file bytes runs in a child process of the host, the decode worker. A decode worker serves one decode slot, and it serves the next task of its slot when a task ends with an answer, thus a small read starts no process.
- A thread inside the decode worker samples the resident memory of its process, and it ends the process past the memory of a decode slot (512 MiB). The limit covers the V8 heap and the typed arrays, under Node and Bun. The caller gets `out_of_memory`, and the next task starts a new decode worker.
- The deadline and the cancel of a task end its decode worker. The kinds of a failure stay `out_of_memory`, `timed_out`, `aborted`, and `crashed`, and the new kind `answer_too_large` refuses an answer of more than 32 MiB.
- The bytes of a task go to the decode worker through the IPC pipe, as a copy. The option `transfer` and the option `heapMib` of a task are deleted.
- A decode worker gets no environment variable of the host.
- A host that embeds the worker entry in a Bun executable keeps its entry. The harness copies the embedded entry one time into a private directory, and it starts the copy with the executable.
- `web_fetch` reads the text of a fetched PDF in a decode worker, not on the main thread.
- A `read_table` read past the cell budget gives the first rows of its range that fit, and a `note` that names the cut and the next offset. Before, it was an error.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `host-memory-bounds`: a decode worker is a reused child process with a memory limit on its resident memory, not a worker thread with a heap limit. The bytes go to it as a copy.
- `web-research-tools`: the text of a fetched PDF decodes in a decode worker.
- `script-tools`: a `read_table` read past the cell budget gives the rows that fit, with a note.

## Impact

- `harness/src/lib/host-workers.ts`: the pool of decode workers, the memory limit, and the start of the embedded entry.
- `harness/src/tools/script/codemode-worker.ts`: the entry serves the decode worker, its memory thread, and the VM of a script.
- `harness/src/tools/research/web-fetch.ts`: the PDF decode.
- `harness/src/report-model/production-resolver.ts`, `harness/src/tools/script/file-tools.ts`: the cut of a table read at the budget. The report resolver keeps its refusal of a table over its budget.
- The callers of `transferable` and `transfer` (`file-tools.ts`, `enrich.ts`, `production-resolver.ts`, `list-available-refs.ts`).
- No embedder change: `ScriptRuntime.workerUrl` stays the one entry. No new dependency.
