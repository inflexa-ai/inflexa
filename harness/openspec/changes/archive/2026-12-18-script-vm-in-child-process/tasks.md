# Tasks

## 1. Tests first

- [x] 1.1 Under a Node host with `NODE_OPTIONS=--max-old-space-size=3072`, and under a host with the flag on its command line, the launcher of the VM takes a `result` message of 100 MiB and ends on one of 150 MiB, the script slot is free, and a script that follows gives its result. Verify: the driver test fails before the change (the worker thread takes 150 MiB) and passes after it.
- [x] 1.2 A script that allocates past 256 MiB in its VM fails as `memory`, its slot is free, and the next script gives its result. A cancel of a script that runs frees its slot. Verify: the tests through `createRunScriptTool` pass under Bun.
- [x] 1.3 A script worker holds no environment variable of the host, with `NODE_OPTIONS` set in the host. Verify: the Node driver reads the environment of the child with `ps`.
- [x] 1.4 The entry in the role `script` ends when the host closes the channel, before and after the start message, and when the host dies while the VM runs. A start message whose module does not compile gives a `crash` and an exit of code 1. A message of the host that comes before the thread runs reaches the thread. Verify: a host that calls `disconnect()` at each point, a host that `SIGKILL` ends, and a driver of the entry with each fault.
- [x] 1.5 A Node host that gives `workerUrl` and `wasmPath` as files runs a script. A path that does not exist names the path, and the same tool loads the wasm when the file is there. Verify: the Node driver with the built entry and a copy of the wasm.
- [x] 1.6 A Bun executable that embeds the entry and the wasm runs a script. Verify: the compiled test driver gives the value of the script.

## 2. The script worker

- [x] 2.1 `lib/host-workers.ts`: `forkWorker`, shared by the decode worker and the script worker: the entry, the copy of an embedded entry, the empty environment, the directory of the entry, the `advanced` serializer, and the `execArgv` of each runtime. Verify: 1.3, 1.5, 1.6, and the decode tests pass.
- [x] 2.2 `tools/script/codemode-worker.ts`: the role `script`, the relay that chains the messages behind the start of its thread, the `crash` and the exit of code 1 on a fault, and the exit on `disconnect` with the check of `process.connected`. Verify: 1.4 and each test of a script pass.
- [x] 2.3 `tools/script/run-script.ts`: the launcher forks the child, reads the wasm lazily and sends the bytes in the start message, frees the slot on `exit`, on an `error` of a child that is gone, and on a throw, and `stop()` sends `SIGKILL` after `holdOpen(child, false)`. Delete `workerLimits` and `WORKER_HEAP_MESSAGE`. Export the launcher as `scriptVmLauncherForTest`. Verify: 1.1, 1.2, and the tests of `run-script.test.ts` pass.
- [x] 2.4 `SCRIPT_SLOT_MIB` is 624 MiB and `DEFAULT_HOST_WORKER_MEMORY_MIB` is 2896 MiB. Verify: the budget tests give the slots of the spec, and the report gives the measured resident memory of a child at rest and of a child that relays a nested result of 64 MiB with its VM near its limit, which is the margin that the spec names.

## 3. Findings and documents

- [x] 3.1 `harness/CLAUDE.md` names the script worker as a child process. Verify: the paragraph on the heavy workers matches the spec.
- [x] 3.2 The latency of a small script before and after, under Node and Bun, is in the report. Verify: the report holds the numbers.
- [x] 3.3 The Purpose of `host-memory-bounds` names the child process at sync. Verify: `openspec validate` passes after the sync.
