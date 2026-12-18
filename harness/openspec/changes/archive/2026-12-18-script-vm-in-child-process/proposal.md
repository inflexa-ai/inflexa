# Proposal

## Why

The VM of a script runs in a worker thread with `resourceLimits` of 128 MiB. Node ignores those limits when the host process starts with `--max-old-space-size` on its command line or in `NODE_OPTIONS`: each worker thread then gets the heap cap of the host. A host that sizes its own heap beside the worker memory, as the harness asks, silently loses the V8 cap of each `run_script` worker (issue #1091).

## What Changes

- The VM of each script runs in a child process of the host, the script worker. The main thread of the child relays the messages between the host and a worker thread that runs the VM.
- The script worker starts with an empty environment, with no flag of the host, and with the V8 limits of a script worker: an old generation of 128 MiB and a young generation that `--max-semi-space-size` sets. The limits hold for each isolate of the child, under a host with any heap flag.
- A script past its V8 heap cap or its QuickJS VM cap fails alone. The host continues, and the script slot is free when the child exited.
- The script worker ends when its host dies or when its IPC channel closes.
- The host sends the bytes of the QuickJS wasm to the child through the pipe, also when `ScriptRuntime.wasmPath` is a path that only a Bun executable reads. The child compiles them.
- The worker entry gets a fourth role: a child process with the argument `script` is the script worker.
- A script slot holds 624 MiB, because a script worker is a process with two isolates. The default worker memory of a host becomes 2896 MiB.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `host-memory-bounds`: the VM of a script runs in a child process with explicit V8 limits, not in a worker thread of the host. The worker entry has the role `script`. A script slot holds 624 MiB.
- `script-tools`: the VM of a script runs in a child process of the host whose V8 heap limit holds under a host with a heap flag, and a script past its V8 heap cap fails alone.

## Impact

- `harness/src/lib/host-workers.ts`: the start of a script worker beside the start of a decode worker, the V8 flags of a child, and the size of a script slot.
- `harness/src/tools/script/run-script.ts`: the launcher of the VM starts a child and sends the wasm bytes.
- `harness/src/tools/script/codemode-worker.ts`: the role `script`, the relay.
- `harness/src/tools/script/test/script-worker.test.ts`, `harness/src/lib/test/host-workers.test.ts`, `harness/src/workspace/test/read-access-graph.test.ts`: the tests of the change.
- `harness/src/runtime/assemble.ts`: the JSDoc of `CoreRuntimeDeps.hostWorkerMemoryMib`.
- `harness/CLAUDE.md`: the paragraph on the heavy workers.
- No embedder change: `ScriptRuntime.workerUrl` and `ScriptRuntime.wasmPath` keep their meaning, and the script tool API, `NESTED_RESULT_LIMIT_CHARS`, and the provenance records stay as they are. No new dependency.
