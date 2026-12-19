# Design

## Context

See proposal.md - Why.

`tools/script/run-script.ts` owns the launcher of the VM (`scriptVmLauncher`): it takes a script slot, starts a `Worker` with `resourceLimits` and `workerData` (the start data, the compiled wasm module, and an interrupt flag), and gives pi-codemode a channel `{ post, stop }`. The messages between the host and the VM are those of pi-codemode: `call`, `output`, `done`, and `crash` go up, and `result` goes down. A tool result crosses as a JSON string of at most 32 MiB characters.

`lib/host-workers.ts` starts a decode worker with `fork`, from the one worker entry `tools/script/codemode-worker.js`, in the directory of the entry, with an empty environment, the `advanced` serializer, and `--max-old-space-size` under Node. A host that bundles the harness gives the entry as `ScriptRuntime.workerUrl`, and a Bun executable gives a path that only the executable reads (`/$bunfs/...` or `B:\~BUN\...`). The harness copies such an entry before it forks the copy.

Probes of this change (Node 24.21.0, Bun 1.4.2, macOS):

| Probe | Result |
| --- | --- |
| A `Worker` with `resourceLimits` of 16 MiB, in a host with no V8 flag | dies after 24 ms with `ERR_WORKER_OUT_OF_MEMORY` |
| The same, in a host with `--max-old-space-size=3072` on its command line or in `NODE_OPTIONS` | heap limit 3096 MiB; allocated 1150 MiB and stayed alive |
| `--max-old-space-size=N` in a fresh process | dies a few MiB above N MiB of live JS data; typed arrays are outside the cap |
| `--max-old-space-size=128 --max-semi-space-size=8` | `heap_size_limit` 152 MiB, the same as `resourceLimits` of 128 MiB and 16 MiB |
| A child with `--max-old-space-size=128` takes 20 messages of 60 MiB | heap stays at 63 MiB; without the flag it reaches 124 MiB |
| A child with a free main thread and a thread that spins, after `SIGKILL` of its host | gone after 42 ms; a child whose main thread spins stays alive |
| `fork`, 622 KiB of wasm through the pipe, compile, reply | 40 to 97 ms under Node, 20 to 28 ms under Bun |
| The V8 flags under Bun | no effect |
| The `json` serializer, a message of 64 MiB, a child of 128 MiB | the child dies of a V8 heap error; the `advanced` serializer delivers the messages one at a time |

The VM side of pi-codemode holds one message at a time, and the protocol bounds each one. Thus no legal script puts more than 64 MiB of V8 heap in the VM thread in a way that a test can repeat. The V8 cap is a net for a fault and for messages that overlap in time.

## Goals / Non-Goals

**Goals:**

- The V8 heap cap of a script worker holds under a host with any heap flag, on its command line or in `NODE_OPTIONS`.
- A script past its V8 cap or its VM cap fails alone, frees its slot, and the next script runs.
- A script worker ends with its host.
- A bundled host keeps `ScriptRuntime.workerUrl` and `ScriptRuntime.wasmPath`.

**Non-Goals:**

- No memory thread in a script worker. A legal script at its caps holds more resident memory than a thread at the size of a slot permits, and the issue asks for the V8 cap and the VM cap.
- No pool of script workers. Each script starts a child, as each script starts a thread today.
- Bun gets no V8 cap from the flags. It had none from `resourceLimits` either.

## Decisions

### A child process with a relay, and the VM in a thread of the child

`scriptVmLauncher` forks the worker entry with the argument `script`. The main thread of the child is the relay: it takes one start message from the host (the start data of the VM and the bytes of its wasm module), compiles the module, starts the VM in a `Worker` of the child from the same entry, and copies each message between the process channel and the thread.

Alternative: the VM on the main thread of the child. A spinning VM then blocks the one thread that must see the `disconnect` of the host, thus the child needs a thread that watches its parent, as a decode worker does. The stack of the main thread is smaller than the stack of a worker thread, thus QuickJS needs a lower stack guard, and a script recurses about half as deep. A V8 heap failure is a fatal error of the process, not an event that the relay can report as a memory failure. Rejected.

### The V8 limits are flags of the child

Under Node the child starts with `--max-old-space-size=128` and `--max-semi-space-size=8`. The flags hold for each isolate of the child, the relay and the VM thread. The child gets an empty environment, thus `NODE_OPTIONS` does not reach it, and its `execArgv` is the list of the harness, not `process.execArgv` of the host. A V8 flag of the host cannot override a limit here, because the limit is a flag too. Under Bun the child starts with `--no-env-file` only.

Alternative: no flag, and `resourceLimits` on the thread of the child as today. The limits then hold only because no flag reaches the child, and the relay isolate has no heap pressure: its garbage stays until V8 chooses to collect it (probe: 124 MiB without the flag, 63 MiB with it). Rejected.

`workerLimits` goes away: no harness code starts a `Worker` with `resourceLimits`.

### The host sends the bytes of the wasm

The host reads the wasm at the first launch of the tool when `ScriptRuntime.wasmPath` is set, and it keeps the promise of the bytes for the next scripts. A read that fails clears the promise, thus the next script reads again. The bytes go in the start message. The child compiles them. With no path, the child loads the module from the package beside the entry, as the host does today.

Alternative: the child reads `wasmPath`. A path inside a Bun executable does not exist for a child process. Rejected.

### The slot is free when the child is gone

The launcher frees the slot on the `exit` of the child. A synchronous throw from `startScriptWorker` frees the slot directly before a child exists. An `error` of the child, or a throw or callback error of `send`, ends the child through a single idempotent `terminate()` helper: a child that never started (`pid === undefined`), already exited (`exitCode` or `signalCode` is set), or cannot be killed (`!child.kill("SIGKILL")`) frees the slot at once, because it sends no `exit`. Each other child gets `SIGKILL`, and the slot frees on its `exit`. `stop()` calls `terminate()` and resolves at once, as the launcher of pi-codemode does. A per-call `launchAbort` controller passed via `AbortSignal.any([ctx.signal, launchAbort.signal])` and aborted immediately when `sandbox.execute()` settles (before `await live.close()`) ensures that a caller abort, `SCRIPT_TIMEOUT_MS`, or `sandbox.close()` while waiting for a script slot leaves `scriptSlots.waiting` immediately without starting a ghost child. The `close` that follows a child exit sends a failure (unless already stopped), and pi-codemode ignores it after the first outcome.

### The child ends with its channel

The relay registers `process.once("disconnect", () => process.exit(0))` before it waits for the start message, and it checks `process.connected` at once: the channel can close before the entry runs. A host that dies closes the pipe, and the child sees the `disconnect`, because its main thread only relays. A host that closes the channel gives the same event.

### The relay loses no message, host backpressure bounds in-flight replies, and faults exit cleanly

The relay starts its thread from the start message, buffers any host messages that arrive before the thread runs, and forwards messages directly to the thread once running. The VM thread wraps the single `parentPort.on("message", ...)` registration of `pi-codemode` (keeping the port paused until `startVm` completes) and posts `{ type: SCRIPT_WORKER_ACK }` right after `session.deliver` returns. The host owns all flow control: per-script nested-call slots (`SCRIPT_CALL_SLOTS = 4`, backed by the shared `createSlotQueue` helper in `lib/host-workers.ts`) bound both nested tool calls and `describe` global calls before allocation and `JSON.stringify` serialization and stay held until `SCRIPT_WORKER_ACK` arrives. Each nested call reserves its call-order index and `invocationId` synchronously before awaiting any queue (`state.reserveCall()`), recording `calls`, `nested`, `reads`, and `writes` by reserved index so provenance and `outcome.calls` stay in exact call order regardless of completion order. Serial tools wait on a per-script width-1 `serialSlots` queue before acquiring `callSlots` (so blocked serial tools hold at most one call slot and never starve concurrent tools), acquire `ctx.callLock` only around `tool.execute` (never holding the shared lock while waiting for `callSlots`), check cancellation right before `tool.execute`, and pair every emitted `tool-started` frame with an idempotent `tool-finished`. `ScriptState` owns the settlement boundary: right after `sandbox.execute()` settles (and before `await live.close()`), `await state.finalizePending()` stops new calls (`closing = true`), emits `tool-finished (outcome: "error")` for any still-open started call, drains in-flight finishes, and freezes state (`settled = true`) so no late completion can mutate the immutable snapshot arrays or emit frames after `live.close()`. `scriptVmLauncher` sends at most one reply at a time to the child and enforces a safety ceiling on queued replies (`MAX_PENDING_REPLIES`, `MAX_PENDING_REPLY_CHARS`). `send()` passes a callback to `process.send(message, () => undefined)` so an async `EPIPE` when the host disconnects mid-write never emits an unhandled `process` `'error'` event. `fail()` is idempotent via a `failed` flag and stops `relay()`; `thread.on("message")` routes VM-init `{ type: "crash" }` messages through `fail()` so `thread.once("exit")` never emits a second crash. Because `pi-codemode/worker` catches all `main()` rejections and emits `{ type: "crash" }`, `thread.on("error")`, silent `thread.once("exit")`, and `relay`'s `started.postMessage` catch are defensive safety nets for unexpected runtime crashes outside normal `pi-codemode/worker` paths.

### The size of a script slot

A script slot holds 624 MiB: the sum of the limits of its child. That is two isolates of 152 MiB (128 MiB of old generation and 24 MiB of young generation), the 256 MiB of the VM, and 64 MiB for the process at rest (50 MiB under Node with the module compiled, 30 MiB under Bun), the code of the module, and the thread stacks. The number is a budget. A child passes it by the buffers outside V8 that one message takes: the channel holds the serialized bytes of a message, and the relay and the thread hold a copy each. The build measures the resident memory of a child at rest and of a child that relays a nested result of 64 MiB with its VM near its limit. The spec names that margin, as it names the margin of a sample for a decode slot, and the host keeps it for each script slot. A decode slot keeps 512 MiB. With no memory from the host, the harness keeps two decode slots and three script slots: 2896 MiB.

Alternative: keep 400 MiB and document a margin. The host sizes its container from the slots, thus a wrong number under-provisions the container. Rejected.

Alternative: a memory thread that ends a script worker at the size of its slot. A legal script at its caps holds more resident memory than that, thus the thread would end scripts that the limits permit. Rejected.

## Risks / Trade-offs

- [Each script starts a process] → 40 to 97 ms under Node and 20 to 28 ms under Bun for the start, against about 10 ms for a thread. The report gives the latency of a small script before and after.
- [The default worker memory grows from 2224 MiB to 2896 MiB] → The number is the sum of the limits of the children. A host that gives `hostWorkerMemoryMib` keeps its own number.
- [A child passes its slot by the buffers of one message] → The channel, the relay, and the thread hold a copy each. The spec names that margin beside the margin of a sample of a decode worker, and the report measures it.
- [A relay isolate that passes its cap aborts the child] → The message of the failure names the signal, and the kind is `sandbox`. A legal message is at most 64 MiB, and the relay holds one at a time, thus only a fault reaches it.
- [A test that proves the V8 cap must send a message that no legal script sends] → The test drives the launcher with one `result` message of 150 MiB. See the map, rule 3.
## Responsibility map

The map is the contract of the reviews. Each row is one rule of the change. Paths are under `harness/src/`.

### Rules

| Id | Rule | Enforced at | Test | Findings |
| --- | --- | --- | --- | --- |
| 1 | A script worker starts with an empty environment (`NODE_V8_COVERAGE: undefined` so Node does not propagate it), plus `BUN_BE_BUN=1` for a copy of an embedded entry. It holds no variable of the host. | `lib/host-workers.ts:437` (`forkWorker`) | a script worker holds no environment variable of the host, including `NODE_OPTIONS` and `NODE_V8_COVERAGE` | `1091-3` |
| 2 | Under Node, a script worker starts with `--max-old-space-size=128` and `--max-semi-space-size=8`, and with no other flag. Under Bun, with `--no-env-file`. The list is never `process.execArgv`. | `lib/host-workers.ts:441`, `:472` | rule 3 under a host with `NODE_OPTIONS=--max-old-space-size=3072` and CLI flag; asserts `--max-old-space-size`, `--max-semi-space-size=8`, and absence of host flag | `F8` |
| 3 | Each isolate of a script worker dies past its V8 limit, under a host with any heap flag. | rule 2 | event-driven `result` of 100 MiB delivers and keeps `inUse: 1`, `result` of 150 MiB ends the worker with `SIGABRT`; independent inner `Worker` thread check launched via production `startScriptWorker(innerProbeFile)` under host flags proves ~152 MiB `heap_size_limit` and `ERR_WORKER_OUT_OF_MEMORY` / `SIGABRT` on a 150 MiB allocation in the inner isolate | `F6`, `F7`, `1091-22`, `F32` |
| 4 | The VM keeps its memory limit of 256 MiB. | `tools/script/run-script.ts:66` | a script past the VM cap fails as memory | |
| 5 | The host reads the wasm at the first launch from `ScriptRuntime.wasmPath`, keeps the promise for the next scripts, and clears it when the read fails. The bytes go in the start message. With no path, the child loads the module beside the entry. | `tools/script/run-script.ts:535`, `tools/script/codemode-worker.ts:141` | a Node host with a path of the entry and a path of the wasm; a Bun executable with the embedded entry and wasm; a missing `wasmPath` names the path and succeeds on the same tool once the file appears | `1091-5`, `F3` |
| 6 | The script slot is free when the child is gone, for each outcome: on `exit`. A synchronous `startScriptWorker` throw frees the slot directly. A single idempotent `terminate()` helper (used by `fault()` and `stop()`) frees the slot at once when the child never started, already exited, or `kill("SIGKILL")` returns false, and ends each other child with `SIGKILL`. Aborting, timing out (`SCRIPT_TIMEOUT_MS`), or closing the sandbox while waiting for a script slot cancels `acquireScriptSlot` via per-call `launchAbort` aborted immediately when `sandbox.execute()` settles (before `await live.close()`). `scriptWorkers` skips unstarted children (`pid === undefined`) and removes entries on both `exit` and `close`. | `tools/script/run-script.ts:551`, `:558`, `:567`, `:599`, `:858`; `lib/host-workers.ts:298`, `:472` | death by V8, by VM cap, by deadline while running (after `announce`, 1000 ms headroom), by cancel while running, by cancel while waiting, by timeout while waiting (deterministic `waiting === 0` pre-release + post-release microtask flush), waiting for a held slot until freed, sync `startScriptWorker` throw (`/$bunfs/no-such-worker.js`), and async failed `fork` leave `inUse: 0`, `waiting: 0`, and `scriptWorkers` empty, and the next script runs | `1091-4`, `1091-21`, `1091-42`, `F1`, `F11`, `F12`, `F17`, `F19`, `F21`, `F25`, `F34`, `F38`, `F41`, `F44`, `F45`, `F46`, `F49`, `F54`, `F56` |
| 7 | `stop()` calls `terminate()` (`holdOpen(child, false)`, `SIGKILL`) and resolves at once. `post` does nothing when stopped or when the channel closed, `child.on("message")` and `fault()` ignore late events/callbacks once `stopped` is true, and a throw or callback error of `send` on a live channel becomes a `sandbox` failure. | `tools/script/run-script.ts:567`, `:576`, `:581`, `:600`, `:626` | cancel of a running script (`AbortError`); `post` after `stop` asserts `failures` is empty (`[]`); uncloneable `post` emits `sandbox` failure naming `"The script worker took no message"` and frees slot | `F17`, `F24`, `F25`, `F33`, `F52` |
| 8 | The first outcome wins. A failure that the `close` of the child sends after `done` changes nothing. | pi-codemode `Execution.finish` (no change) | each test of a script that succeeds; end-to-end corrupt wasm delivers `CompileError` before `close` | `F17`, `F18`, `F29` |
| 9 | The relay registers its exit on `disconnect` before it waits for the start message, exits at once when `process.connected` is false, and passes a callback to `process.send` so async `EPIPE` never emits an unhandled `process` `'error'` event. | `tools/script/codemode-worker.ts:93`, `:99` | a host that calls `disconnect()` while the VM runs, while the VM sends large output under Node (EPIPE), and before it sends the start | `F18`, `F20` |
| 10 | A script worker ends when its host dies, also while the VM spins. | rule 9; the main thread stays free | the kernel ends the host with `SIGKILL`; the child is gone (cleanup guards `pid > 0` and kills `host` in `finally`, no gratuitous sleep) | `F5`, `F27` |
| 11 | The host owns flow control and nested-call settlement: per-script `callSlots` (`SCRIPT_CALL_SLOTS = 4`, using shared `createSlotQueue`) bound nested tools and `describe` before allocation/`JSON.stringify` and hold each permit until `SCRIPT_WORKER_ACK` (`ScriptWorkerAckSchema`). Each nested call reserves its call-order index and `invocationId` synchronously before awaiting any queue (`state.reserveCall()`), stores `calls`/`nested`/`reads`/`writes` by reserved index for immutable call-order snapshots, pairs every `tool-started` frame with an idempotent `tool-finished`, and closes the local activity tracker entry if `ctx.emit(startFrame)` rejects. Serial tools queue on per-script width-1 `serialSlots` before acquiring `callSlots` and enter `ctx.callLock` only for `tool.execute` (checking abort/closing first). `state.runFinish()` cleans up via `promise.then(cleanup, cleanup)` (no unobserved rejection), and `state.finalizePending()` runs immediately when `sandbox.execute()` settles (before `live.close()`), draining all pending and in-flight finishes via `Promise.allSettled` before setting `settled = true` and propagating any failure. `scriptVmLauncher` sends one reply at a time and enforces `MAX_PENDING_REPLIES` / `MAX_PENDING_REPLY_CHARS`. The relay buffers pre-start messages, forwards directly once running, and uses idempotent `fail()` for VM-init `{ type: "crash" }` messages as well as defensive `thread.on("error")`, silent `thread.once("exit")`, and `started.postMessage` catch paths. | `tools/script/codemode-worker.ts:104`, `:106`, `:124`, `:143`, `:151`, `:153`, `:177`; `tools/script/run-script.ts:78`, `:303`, `:346`, `:591`, `:814`, `:820`, `:860`, `:868`, `:916`; `lib/host-workers.ts:116`, `:250` | early `id: 1` result settles script; 12 parallel `describe()` calls succeed; parallel calls finishing `[3, 1, 2]` fold `calls` and `nested` as `[1, 2, 3]`; external `ctx.callLock` held across timeout finalizes `tool-finished` before final activity frame with no post-release mutation or execution; abort inside async `ctx.emit(tool-started)` emits `tool-finished (outcome: "error")` without running `tool.execute`; rejected finish emit leaves no unhandledRejection and still drains sibling finishes before `settled = true`; rejected start emit closes tracker entry as `error`; 4 blocked serial tools do not starve concurrent tools, serial wait for `callSlots` never holds `ctx.callLock`, and aborted queued serial tools never run; 8 concurrent 62 MiB UTF-16 calls cap active tools at 4; exact-limit and +1 assertions for `maxPendingReplies` and `maxPendingReplyChars`; corrupt wasm, malformed start, and 8-byte empty wasm VM init crash emit exactly one `crash` and exit 1 | `1091-1`, `1091-20`, `1091-23`, `1091-31`, `1091-32`, `1091-33`, `1091-39`, `1091-40`, `1091-41`, `1091-47`, `1091-48`, `1091-49`, `1091-57`, `1091-59`, `1091-60`, `F2`, `F10`, `F17`, `F20`, `F22`, `F23`, `F28`, `F31`, `F35`, `F37`, `F38`, `F39`, `F40`, `F42`, `F43`, `F47`, `F48`, `F50`, `F53`, `F55` |
| 12 | Non-embedded worker entry paths are resolved to absolute paths before `fork` so `cwd: dirname(file)` never duplicates relative directories. An entry inside a Bun executable is copied before the fork (`host-worker.js` in `harness-worker-`), reading the embedded bytes before creating the temp directory and removing the temp directory if writing or renaming fails, for a script worker as for a decode worker. `forkWorker` takes `entry`; `startScriptWorker` takes optional `entry` defaulting to `hostWorkerEntry()` (which respects `entryOverride`). | `lib/host-workers.ts:398` (`copyOfEmbeddedEntry`), `:431` (`forkWorker`), `:472` (`startScriptWorker`) | relative `workerUrl` string runs a script under Node; Bun executable that embeds the entry and the wasm runs a script; missing embedded path (`/$bunfs/no-such-worker.js`) leaks no temp dir | `1091-2`, `F15`, `F18`, `F29`, `F51` |
| 13 | A script slot is a budget of 624 MiB: the sum of the limits of its child. The spec and `CoreRuntimeDeps.hostWorkerMemoryMib` JSDoc name and quantify the margin (+51 to +425 MiB in a Node probe) that the buffers of one message take, and the host keeps it. | `lib/host-workers.ts:73`, `runtime/assemble.ts:235` | budget tests; measured RSS (`> 0`) of a child at rest, under a 62 MiB UTF-16 result + 160 MiB VM heap, and under 8 concurrent 62 MiB UTF-16 calls (with max active calls ≤ 4) | `1091-1`, `1091-20`, `1091-34`, `F4`, `F9`, `F16`, `F26`, `F27`, `F30` |
| 14 | The entry has four roles: the argument `decode`, the data `memory-thread`, the argument `script`, and each other thread is the VM. | `tools/script/codemode-worker.ts:78`, `:91`, `:161`, `:193` | the decode tests; the tests of rules 9 and 10; each test of a script | |
| 15 | The kinds of a failure stay. An exhausted heap of the QuickJS VM is `memory`. An abort of the child on its V8 heap is `sandbox`, and its message names the signal (`typeof signal === "string"`) or the exit code. `WORKER_HEAP_MESSAGE` and dead `WatchReportSchema` are deleted; `hostWorkerEntry` is internal. | `tools/script/run-script.ts:613`, `:652` | rule 3 names the signal; rule 4 gives `memory`; failed spawn formats numeric code cleanly | `F11`, `F13`, `F14` |

### Access

| Caller | Action | Owner of the data | Answer |
| --- | --- | --- | --- |
| The host | starts a script worker | the host: the start data and the wasm bytes | the child takes one start message, then `result` messages only |
| The VM thread | calls a tool, prints, returns | the host: the tool table and each result | the relay copies the message; the host checks its shape (`Execution.handleMessage`) |
| The host | posts a `result` | the host | the relay copies it to the thread; the thread checks its shape |
| The script | reads the environment, the flags, or the files | nobody: the VM has no `process` | the script sees none of them |

### Copies

| Copy | Key | Writer | Invalidation | Maximum staleness |
| --- | --- | --- | --- | --- |
| The wasm bytes in the host | one per `run_script` tool | the first read of `ScriptRuntime.wasmPath` | none: a change of the file at runtime is out of scope, as for `loadQuickJSWasm` today | the life of the tool |
| The compiled module | one per script | the relay | the child exits with the script | none |
| The copy of an embedded entry | the embedded path | `copyOfEmbeddedEntry` (no change) | before each start (no change) | none |
| A message | its place in the order | the sender | the host bounds concurrent active + unacknowledged tool and `describe` calls to `SCRIPT_CALL_SLOTS` (4) and keeps at most one reply in flight to the child, releasing the next on `SCRIPT_WORKER_ACK` | one reply in child; at most `SCRIPT_CALL_SLOTS` in host |

### Concurrency

| Pair | Result |
| --- | --- |
| `stop()` and a `post` that follows | `post` returns early when `stopped` or `!child.connected`, and `fault()` ignores late `send` callbacks once `stopped` is true; no spurious failure is emitted |
| The `exit` of a child and a script that waits for a slot | the slot frees on `exit`; the waiter takes it |
| `done` of the VM and `disconnect` in the child | the host finished before it sent `SIGKILL`; the child exits; no message is lost |
| The death of the host and a VM that spins | the main thread of the child is free; `disconnect` fires; the child exits |
| Two scripts | one child each; the slots bound the count |
| Parallel tool or `describe()` calls completing together | per-script `callSlots` (`SCRIPT_CALL_SLOTS = 4`) hold each permit until `SCRIPT_WORKER_ACK` so at most 4 calls execute/serialize concurrently in the host; `scriptVmLauncher` sends one reply at a time to the child and enforces a safety ceiling on queued replies |
| Blocked serial tools alongside concurrent tools | serial tools wait on per-script width-1 `serialSlots` before acquiring `callSlots` (holding at most 1 call slot, never starving concurrent tools), enter shared `ctx.callLock` only around `tool.execute` (never holding `ctx.callLock` while waiting for `callSlots`), and check cancellation right before `tool.execute` |
| Cancel, timeout, or `sandbox.close()` while waiting for a script slot | per-call `launchAbort` aborted immediately when `sandbox.execute()` settles cancels `acquireScriptSlot`, so the waiter leaves `scriptSlots.waiting` and never forks a ghost child process |
| Script timeout or cancel while a nested call is in flight or blocked on `ctx.callLock` | `state.finalizePending()` runs immediately after `sandbox.execute()` settles and before `live.close()`, emitting `tool-finished (outcome: "error")` for any still-open started call, draining in-flight finishes, and setting `settled = true` so late completions never run `tool.execute`, never emit post-`live.close()` frames, and never mutate the immutable call-order snapshots |

### Questions for the user

Linus accepted the map (commit `943b9a4a2`) with five corrections, which the rules above hold: rule 15 names the two kinds and deletes `WORKER_HEAP_MESSAGE`; rule 6 frees the slot on an `error` of a child that is gone, and on a throw; rule 11 chains the messages behind the start of the thread and names each fault; rule 9 checks `process.connected`; rule 5 reads the wasm lazily and keeps its promise; `startScriptWorker` takes an optional entry (`forkWorker` takes `entry`). The launcher is exported as `scriptVmLauncherForTest`, out of the public surface. A script slot is 624 MiB and the default is 2896 MiB. A script worker gets no memory thread. Under C321, Path 1 bounds nested-call concurrency per script (`SCRIPT_CALL_SLOTS = 4`) held until `SCRIPT_WORKER_ACK`, keeps host-side 1-in-flight gating + reply-queue ceiling, removes duplicate relay `inFlight` gating, and cancels queued slot waits on timeout via per-call `launchAbort`.
