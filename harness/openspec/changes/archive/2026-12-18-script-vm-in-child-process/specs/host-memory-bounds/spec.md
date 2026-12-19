# Spec Delta

## ADDED Requirements

### Requirement: The VM of a script runs in a child process with explicit V8 limits

The VM of each script MUST run in a child process of the host, the script worker, and the VM MUST run in a worker thread of that process. The script worker MUST start with an empty environment, thus no environment variable of the host reaches it. Under Node, it MUST start with the V8 limits of a script worker as flags of its own: an old generation of 128 MiB, and a semi-space of 8 MiB. The flags MUST be those of the harness and not those of the host. The limits MUST hold under a host that sets `--max-old-space-size` on its command line or in `NODE_OPTIONS`. The script slot MUST be free when the script worker exited, and also when the host cancels a script that runs. The bytes of the QuickJS wasm MUST reach a script worker, and a path of the wasm that does not exist MUST fail each script until the file is there. A script worker MUST end when its host dies or when its IPC channel closes, also while the VM runs, also before its start message. A fault at the start of a script worker MUST send the host a `crash` that names the cause, and MUST end the child with a code other than 0. The host MUST send a message to a script worker with the `advanced` serializer, because the `json` serializer ends a script worker of 128 MiB on a legal message.

#### Scenario: A host with a heap flag

- **GIVEN** a Node host that starts with `NODE_OPTIONS=--max-old-space-size=3072`
- **WHEN** a script worker holds more V8 heap than the old generation of 128 MiB
- **THEN** only the script worker ends
- **AND** the host continues, its script slot is free, and the next script gives its result

#### Scenario: A message under the limit

- **GIVEN** a Node host that starts with `NODE_OPTIONS=--max-old-space-size=3072`
- **WHEN** a script worker receives a message of 100 MiB
- **THEN** the script worker continues

#### Scenario: The environment of a script worker

- **GIVEN** a host process with an API key in its environment, and with `NODE_OPTIONS`
- **WHEN** a script worker starts
- **THEN** the environment of the script worker holds no variable of the host

#### Scenario: The kernel ends the host

- **GIVEN** a script worker whose VM runs
- **WHEN** the kernel ends the host process
- **THEN** the script worker ends

#### Scenario: The host closes the channel

- **GIVEN** a script worker that waits for messages
- **WHEN** the host closes its IPC channel
- **THEN** the script worker ends

#### Scenario: The host closes the channel before the start

- **GIVEN** a script worker that starts
- **WHEN** the host closes its IPC channel before it sends the start message
- **THEN** the script worker ends

#### Scenario: A fault at the start of a script worker

- **GIVEN** a start message whose module does not compile
- **WHEN** the script worker starts
- **THEN** the host receives a `crash` that names the cause, and the script worker ends with a code other than 0

## MODIFIED Requirements

### Requirement: The worker entry of a bundled host serves each heavy worker

The decode workers and the script workers MUST start from one worker entry, `tools/script/codemode-worker.js`. The entry MUST select its role from how it starts: a child process with the argument `decode` decodes, a child process with the argument `script` relays the messages between the host and the VM of a script, a worker thread whose worker data names the role `memory-thread` is the memory thread of a decode worker, and each other worker thread runs the VM of a script. A decode worker MUST run no task before its memory thread samples, and it MUST end when its limit does not parse or its memory thread ends. A host that gives `ScriptRuntime.workerUrl` to `assembleCoreRuntime` MUST get that entry for each heavy worker. A host that gives none MUST get the entry beside the module. When the entry is a file that only the Bun executable of the host holds, the harness MUST start each heavy worker from a copy of it with the executable of the host. Before each start, the harness MUST make sure that the directory of the copy is private to its user and that the copy is a regular file of that user, else it MUST make a new copy. At its exit, it MUST remove only its own copies, with no recursive delete. The harness MUST send the bytes of the QuickJS wasm with the first message of a script worker when the host gives `ScriptRuntime.wasmPath`, and the script worker MUST compile them. With no `ScriptRuntime.wasmPath`, the script worker MUST load the module from the package beside the entry.

#### Scenario: A bundled host

- **GIVEN** a host that gives the embedded path of the entry as `scriptRuntime.workerUrl`
- **WHEN** a script reads a table and a step agent reads a PDF
- **THEN** each decode starts its decode worker from that entry

#### Scenario: A bundled host runs a script

- **GIVEN** a host that gives the embedded path of the entry as `scriptRuntime.workerUrl` and the embedded path of the QuickJS wasm as `scriptRuntime.wasmPath`
- **WHEN** a script returns a value
- **THEN** the script worker starts from a copy of the entry, it compiles the wasm from the bytes that the host sent, and the script gives its value

#### Scenario: A Bun executable

- **GIVEN** a Bun executable that embeds the entry, and gives its embedded path
- **WHEN** a script reads a table
- **THEN** the decode worker starts from a copy of the entry, and the read gives its rows

### Requirement: The host gives the memory of its heavy workers

A host MUST be able to give the memory in MiB that the heavy workers of its process hold together, as `hostWorkerMemoryMib` of `assembleCoreRuntime`. The harness MUST fit its slots in that memory: a decode slot holds 512 MiB and a script slot holds 624 MiB, the sum of the limits of a script worker. Two fifths of the slots, rounded, MUST decode, and the others MUST run scripts. Each kind MUST get at least one slot, also when the memory holds fewer than two slots. With no memory, the harness MUST keep two decode slots and three script slots (2896 MiB). A memory that is not a number of MiB from 1 to 1,048,576 MUST fail the boot. The harness MUST log the slots and their memory at boot, and it MUST warn when the slots hold more than the host gave. A decode worker can pass its slot by the memory that it allocates in one sample of its memory thread before it ends, and a script worker can pass its slot by the buffers that its channel and its two isolates hold for one message (measured at 675 MiB peak for one 62 MiB UTF-16 nested result plus 160 MiB in the VM, and up to about 1050 MiB under repeated 62 MiB results in a Node probe, +51 to +425 MiB over the 624 MiB slot), thus the host MUST keep those margins for each slot in the memory of its container.

#### Scenario: A small host

- **WHEN** a host gives 1136 MiB
- **THEN** the process runs one decode worker and one script worker at the same time

#### Scenario: A large host

- **WHEN** a host gives 4000 MiB
- **THEN** the process runs two decode workers and four script workers at the same time

#### Scenario: Less than the smallest budget

- **WHEN** a host gives 100 MiB
- **THEN** the process runs one decode worker and one script worker, and the boot log warns that the slots hold 1136 MiB
