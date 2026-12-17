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

The launcher frees the slot on the `exit` of the child. An `error` of the child, or a throw of the fork or of the first send, ends the child under the condition that the decode worker uses: a child that never started (`pid === undefined`) or that exited (`exitCode` or `signalCode` is set) frees the slot at once, because it sends no `exit`. Each other child gets `SIGKILL`, and the slot frees on its `exit`. `stop()` sends `SIGKILL` and stops to hold the host open, and it resolves at once, as the launcher of pi-codemode does. The deadline, the cancel, and the end of a script call `stop()` through pi-codemode. The `exit` that follows sends a failure, and pi-codemode ignores it after the first outcome.

### The child ends with its channel

The relay registers `process.once("disconnect", () => process.exit(0))` before it waits for the start message, and it checks `process.connected` at once: the channel can close before the entry runs. A host that dies closes the pipe, and the child sees the `disconnect`, because its main thread only relays. A host that closes the channel gives the same event.

### The relay loses no message and names each fault

The relay starts its thread from the start message, and each message of the host that comes before the thread runs waits for it. A start message of another shape, or a module that does not compile, sends a `crash` with the cause and ends the child with code 1, after the send. An `error` of the thread sends a `crash` with the error. The `exit` of the thread sends a `crash` with its code and ends the child with code 1, because the thread stays alive while the host did not end the child.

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
| 1 | A script worker starts with an empty environment, plus `BUN_BE_BUN=1` for a copy of an embedded entry. It holds no variable of the host. | `lib/host-workers.ts:412` (`forkWorker`) | a script worker holds no environment variable of the host | |
| 2 | Under Node, a script worker starts with `--max-old-space-size=128` and `--max-semi-space-size=8`, and with no other flag. Under Bun, with `--no-env-file`. The list is never `process.execArgv`. | `lib/host-workers.ts:413`, `:441` | the test of rule 3 under a host with `NODE_OPTIONS=--max-old-space-size=3072`; rule 1 with `NODE_OPTIONS` set in the host | |
| 3 | Each isolate of a script worker dies past its V8 limit, under a host with any heap flag. | rule 2 | a `result` message of 150 MiB ends the script worker, a message of 100 MiB does not | |
| 4 | The VM keeps its memory limit of 256 MiB. | `tools/script/run-script.ts:58` | a script past the VM cap fails as memory | |
| 5 | The host reads the wasm at the first launch from `ScriptRuntime.wasmPath`, keeps the promise for the next scripts, and clears it when the read fails. The bytes go in the start message. With no path, the child loads the module beside the entry. | `tools/script/run-script.ts:417`, `tools/script/codemode-worker.ts:108` | a Node host with a path of the entry and a path of the wasm; a Bun executable with the embedded entry and wasm; a path that does not exist names the path, and a path that appears then loads | |
| 6 | The script slot is free when the child is gone, for each outcome: on `exit`. An `error` of the child, or a throw of the fork or of the first send, frees the slot at once for a child that never started or that exited (`pid === undefined`, `exitCode !== null`, `signalCode !== null`), and ends each other child with `SIGKILL`. | `tools/script/run-script.ts:435`, `:440`, `:460` | after a death by V8, by the VM cap, and by a cancel of a script that runs, the slot count is 0 and the next script runs | |
| 7 | `stop()` sends `SIGKILL`, calls `holdOpen(child, false)` for the child and its channel, and resolves at once. `post` does nothing when the channel closed, and a throw of `send` becomes a failure. | `tools/script/run-script.ts:450`, `:477` | the test of a cancel; the host ends with no exit call | |
| 8 | The first outcome wins. A failure that the `exit` of the child sends after `done` changes nothing. | pi-codemode `Execution.finish` (no change) | each test of a script that succeeds | |
| 9 | The relay registers its exit on `disconnect` before it waits for the start message, and it exits at once when `process.connected` is false. | `tools/script/codemode-worker.ts:92` | a host that closes the channel; a host that dies before it sends the start | |
| 10 | A script worker ends when its host dies, also while the VM spins. | rule 9; the main thread stays free | the kernel ends the host with `SIGKILL`; the child is gone | |
| 11 | The relay delivers each message of the host after its thread started. A fault of the start sends a `crash` with the cause and ends the child with code 1. An `error` of the thread sends a `crash`. The `exit` of the thread sends a `crash` with its code and ends the child with code 1. The relay copies each message as it is, one at a time. | `tools/script/codemode-worker.ts:98`, `:111`, `:115`, `:118`, `:123` | a start message that does not compile its module; a host that sends a result before the thread runs; the probe of the heap of the relay (63 MiB steady) in the report | |
| 12 | An entry inside a Bun executable is copied before the fork, for a script worker as for a decode worker. `forkWorker` takes the entry as an optional argument and takes the entry beside the module with none. | `lib/host-workers.ts:405` (`forkWorker`), `:441` (`startScriptWorker`) | a Bun executable that embeds the entry and the wasm runs a script | |
| 13 | A script slot is a budget of 624 MiB: the sum of the limits of its child. The spec names the margin that the buffers of one message take, and the host keeps it. | `lib/host-workers.ts:72` | the budget tests; the measurement of the resident memory of a child at rest and under a legal load in the report | |
| 14 | The entry has four roles: the argument `decode`, the data `memory-thread`, the argument `script`, and each other thread is the VM. | `tools/script/codemode-worker.ts:77`, `:90`, `:125`, `:135` | the decode tests; the tests of rules 9 and 10; each test of a script | |
| 15 | The kinds of a failure stay. An exhausted heap of the QuickJS VM is `memory`. An abort of the child on its V8 heap is `sandbox`, and its message names the signal or the exit code. `WORKER_HEAP_MESSAGE` is deleted. | `tools/script/run-script.ts:468`, `:493` | the test of rule 3 names the signal; the test of rule 4 gives `memory` | |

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
| A message | its place in the order | the sender | the relay drops its reference when the handler returns | one message |

### Concurrency

| Pair | Result |
| --- | --- |
| `stop()` and a `post` that follows | `send` fails in its callback; the failure goes to a finished execution, thus nothing changes |
| The `exit` of a child and a script that waits for a slot | the slot frees on `exit`; the waiter takes it |
| `done` of the VM and `disconnect` in the child | the host finished before it sent `SIGKILL`; the child exits; no message is lost |
| The death of the host and a VM that spins | the main thread of the child is free; `disconnect` fires; the child exits |
| Two scripts | one child each; the slots bound the count |

### Questions for the user

Linus accepted the map (commit `943b9a4a2`) with five corrections, which the rules above hold: rule 15 names the two kinds and deletes `WORKER_HEAP_MESSAGE`; rule 6 frees the slot on an `error` of a child that is gone, and on a throw; rule 11 chains the messages behind the start of the thread and names each fault; rule 9 checks `process.connected`; rule 5 reads the wasm lazily and keeps its promise; `forkWorker` takes an optional entry. The launcher is exported as `scriptVmLauncherForTest`, out of the public surface. A script slot is 624 MiB and the default is 2896 MiB. A script worker gets no memory thread.
