# Design

## Context

`lib/host-workers.ts` runs each decode task in a new worker thread with `resourceLimits`, inside a decode slot of a queue of fixed width. The callers hold a slot with `withDecodeSlot`, or call `runHostTask`, and they read a `HostTaskFailure`. The callers do not change: only the place where a task runs changes.

The hosts run the harness under Node (the published package) and under Bun (the tests, and a Bun executable that embeds the worker entry and gives its path `/$bunfs/...` as `ScriptRuntime.workerUrl`).

Probes of this change, at a limit of 400 MiB, a thread that samples each 10 ms (the limit is now 512 MiB, see "The size of a decode slot"):

| Runtime | Typed arrays | V8 heap |
| --- | --- | --- |
| Node 24, macOS | kill at 436 MiB | kill at 444 MiB |
| node:24-slim, docker `--memory=1g` | kill at 406 MiB | kill at 405 MiB |
| oven/bun:1, docker `--memory=1g` | kill at 455 MiB | kill at 444 MiB |

The parent lived in each probe.

## Goals / Non-Goals

**Goals:**

- One decode cannot stop the host process, under Node and under Bun.
- A small decode costs no process start.

**Non-Goals:**

- The VM of `run_script` stays a worker thread. Its VM memory is wasm memory with its own limit.
- `read_table` keeps its 16 MiB cap. A file over the cap stays an error that names an analysis run.
- The HTML extraction of `web_fetch` stays on the main thread. It reads text of at most 5 MB, and it is not a file decode.

## Decisions

### A child process for each decode slot, reused

The pool holds at most one decode worker for each decode slot. The holder of a slot takes an idle decode worker, or starts one with `child_process.fork(entry, ["decode", <limit MiB>], { serialization: "advanced", env, cwd })`. A task that gives an answer gives the decode worker back, when the resident memory of the worker grew by at most 64 MiB since its start. The first PDF loads its parser and grows a worker by about 35 MiB under Bun, thus 64 MiB keeps a PDF worker. A worker keeps the memory of a large decode, and its memory thread counts that memory against the next task, thus a worker that grew ends after its answer. Each other outcome ends the decode worker with `SIGKILL`, and the slot is free when the process exited. An idle decode worker is `unref`, thus it does not keep the host alive.

Alternative: a new process for each task. A process start costs about the same as the worker start of today (Node about 45 ms), thus a small read does not get faster. Rejected.

### The memory limit is a thread inside the decode worker

A thread of the decode worker reads `process.memoryUsage.rss()` each 10 ms, and it sends `SIGKILL` to its own process past the limit. A thread runs while the decode blocks the main thread. The parent maps an exit by `SIGKILL` that it did not send to `out_of_memory`. The kernel OOM killer also sends `SIGKILL`, and that is a memory failure too. Under Node, `--max-old-space-size` at two times the limit keeps the V8 heap limit past the memory limit, because a small container gives V8 a default heap limit under the limit. The memory thread also ends its process when the process id of its parent changes, thus a decode worker whose host died ends while a decode blocks its main thread.

Alternatives:

- `setrlimit` (`RLIMIT_DATA`): kernel-enforced, but Node and Bun have no API for it, and a shell wrapper needs `/bin/sh` in the image of the host. macOS does not enforce it.
- The kernel OOM killer with `oom_score_adj`: Kubernetes sets `memory.oom.group`, thus a container OOM kills each process of the container, the host too.
- A parent that reads `/proc/<pid>/statm`: Linux only, and macOS has no cheap read of the memory of another process.

RSS does not count swapped pages or memory that the macOS compressor holds. Under memory pressure, a decode can pass the limit while its RSS stays under it. That is a residual.

The limit is a sample, not a kernel limit: a decode can pass it by the memory that it allocates in one sample. The worst probe, one `new Uint8Array(4 GiB).fill(1)` in docker `--memory=1g`, ended at 406 to 514 MiB under Node and Bun (three runs each). Thus the bound is the limit plus about 115 MiB, and the container lived.

### The size of a decode slot

A decode slot holds 512 MiB, beside 400 MiB for a script slot. A legal `read_table` read at its caps, a CSV of 16 MiB with 500,000 cells of 30 characters under 60-character column names, peaked at 407 MiB (Bun) and 425 MiB (Node) of resident memory in a decode worker on Linux (`oven/bun:1.4.2` in docker). The decode, the packed answer, and its serialized bytes are alive at the same time. A limit of 400 MiB refused that read, thus the slot holds 512 MiB. The limit of the worker heap before this change, 384 MiB, did not count the typed arrays and the baseline of the worker, thus a decode used more than 400 MiB before too.

### The bytes go as a copy

The IPC channel serializes the task, thus the bytes copy into the pipe. The `transfer` option has no effect on a process, and it is deleted. `transferable` stays: it gives the exact buffer of a view, thus a view of a pooled `Buffer` does not send the whole pool. It is renamed `ownBuffer`, because nothing transfers.

### One entry, three roles

`tools/script/codemode-worker.js` stays the one entry. It selects its role:

- a child process with the argument `decode`: the decode worker
- a worker thread with the worker data `{ role: "memory-thread", memoryLimitMib, host }`: the memory thread of a decode worker
- each other worker thread: the VM of a script

Thus a host that embeds the entry gives no new file. A decode worker runs no task until its memory thread loaded and sent its first message, and a limit that does not parse ends the decode worker.

### An entry inside a Bun executable

A child process of a Bun executable does not see the files that the executable embeds. When the entry path is inside the embedded files (`/$bunfs/` or `B:/~BUN/`), the harness writes the entry into the home of the decode workers, and it forks the copy with `BUN_BE_BUN=1`, thus the executable runs it as a script. The entry is one bundled file, thus the copy needs no other file. The home is removed at the exit of the process. A host that ends with a signal and no handler leaves the home behind.

Alternative: the embedder dispatches its main entry on an argument. That needs a change of each embedder, and the brief permits none.

### No environment and no directory of the host

`fork` gets `env: {}`, plus `BUN_BE_BUN=1` for a copied entry, and `cwd` is the directory of the entry: the directory of the package, or the private directory of a copy. Under Bun, the child is the full Bun runtime, which loads `bunfig.toml` (with its `preload`) and `.env` from its cwd. The directory of the entry holds neither file of the host, and `--no-env-file` stops a `.env` there too (probe: a `.env` in the cwd loads without the flag and not with it). Bun reads no global `bunfig.toml` for a script run (probe in `oven/bun:1`). A Node host makes no temporary directory.

The empty environment prevents an accidental leak only. A decode worker runs as the user of the host, with the file system and the network of the host, thus it is a bound of memory and not of access.

A cleaner of the temporary directory can remove the directory of the copy in a long-lived host, and another user can then make a directory with the same name. Before each start, the host makes sure that the directory is of its user with no group or other bits, and that the copy is a file of its user there, else it makes a new copy. The copy is keyed by the embedded entry, and it goes to a temporary name and a rename, thus a partial write never stands as the copy. At its exit, the host removes the one file and the empty directory of each copy that is still its own, with no recursive delete. A residual: a cleaner that removes the directory in the milliseconds between the check and the fork, and another user who makes the file there first.

### The host reads each message as untrusted

The child serializes each reply one time, and it sends the bytes. The serializer of Node writes each key of each object, thus a table answer goes as the cells of each row under `columns`, and each column name goes one time (`packAnswer`). The child refuses an answer whose bytes pass 32 MiB as `answer_too_large`, a kind of its own, thus a caller names the size limit and not the memory limit. The cell budget of a table counts cells, not bytes, thus a table of long text cells needs this limit.

The host measures each message before it deserializes it, and it parses the reply with a schema. A message over the limit, a message that is no reply, a table answer with more cells than the budget of its task, and a message while no task runs each end the worker as `crashed`. The bounds hold for a child that runs as written. A residual: a child under the control of a file, through code execution in a parser, can still send an answer of a valid outer shape, for example a sparse list of pages, and the IPC channel reads a whole message before the host measures it. Such a child already holds the access of the host user (see above). A table answer that is not packed, and a row with no column past the budget, are no answer.

### A table read past the budget gives the rows that fit

`decodeTable` takes `cutAtBudget`. With it, a read whose cells pass the budget keeps the first rows of its range that fit, and the answer `rows` carries `cut: true`. A parquet read narrows its row range before it decodes a page. `read_table` sets it, and its result gets a `note` with the cut, the offset of the next row, and the ways to read less. The report resolver does not set it, because a value of a report must not come from a part of a table. The counter `over_budget` counts a cut read.

Alternative: a sample of rows across the table. A sample is not a page that a script can continue with `offset`. Rejected.

### `web_fetch` decodes a PDF in a decode worker

`web_fetch` runs the `pdf-text` task through `runHostTask`. A failure of the task is a normal result that names it.

## Risks / Trade-offs

- [A decode passes the limit by one sample] → The slot memory is 512 MiB, and the overshoot was at most 114 MiB in the worst probe, for one sample of 10 ms. A host sizes its container beside the worker memory, with that margin. The slot memory does not count it, because the overshoot lasts one sample.
- [A script reads a cut table as the whole table] → `rowCount` and `totalRows` differ, and the `note` names the cut.
- [An idle decode worker holds memory] → At most one decode worker for each slot, and each is under the limit, thus the slots never hold more than the budget.
- [A copy of 16 MiB through the pipe] → Measured in the tests of the change: the copy is small beside a process start.
- [A decoder that crashes the decode worker] → The parent maps the exit to `crashed`, and the next task starts a new decode worker.
