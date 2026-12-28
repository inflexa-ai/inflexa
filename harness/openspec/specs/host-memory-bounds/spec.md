# host-memory-bounds Specification

## Purpose
Define the standard for memory-heavy work in the host process of the harness. A decode of untrusted file content runs in a decode worker, a child process of the host whose memory thread ends it past the memory of its slot. The VM of a script runs in a script worker, a child process of the host with explicit V8 limits.

A decode past its limit ends only its decode worker. Its call fails, and the host process continues, under Node and under Bun. The limit covers the V8 heap and the typed arrays. A decode worker that gave an answer, and whose memory grew little, serves the next task of its slot. Each heavy worker starts from one worker entry, thus a bundled host embeds one file for all of them.

A drawing needs more memory than a decode. It runs in a decode worker of its own with a larger limit, and the process draws one picture at a time.

A heavy task waits for a slot in the queue of its kind, and each queue has a fixed width for the whole process. The host gives the memory that its workers hold together, and the harness fits its slots in that memory. Thus the host can size its own heap limit beside it. A nested result of a script has a JSON size limit before it goes into the VM.

## Requirements

### Requirement: The heavy workers of a process wait in queues of fixed width

The harness MUST hold one queue for the decode workers and one queue for the script workers, each of a fixed width for the whole process. A task that finds each slot held MUST wait for a slot, and it MUST NOT fail for the wait. A slot MUST be free again when its task ends, for each outcome of the task. A decode worker that the task ends MUST exit before its slot is free. A read MUST hold its decode slot before it loads the bytes of the file, thus a read that waits holds no bytes. A cancel of a read that waits MUST take it out of the queue, and the read MUST NOT load or decode the file.

#### Scenario: A third decode waits

- **GIVEN** two decodes that hold the two decode slots
- **WHEN** a third read starts
- **THEN** the third read waits, and it decodes when the first slot is free

#### Scenario: A waiting read holds no bytes

- **GIVEN** two reads that hold the two decode slots
- **WHEN** a third read starts
- **THEN** the third read loads no bytes until a slot is free

#### Scenario: A cancel while a read waits

- **GIVEN** a read that waits for a decode slot
- **WHEN** its call is cancelled
- **THEN** the read leaves the queue, and it does not load or decode the file

#### Scenario: A failed decode frees its slot

- **WHEN** a decode worker runs out of memory
- **THEN** its slot is free, and the next decode starts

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

### Requirement: A nested result has a size limit before it goes to the VM

Before the harness gives the result of a nested call to the VM, it MUST measure the size of the JSON text of the result, with no copy of the result, and it MUST stop the measure at the limit of 32 MiB. A result over the limit MUST be a failed call, with an Error that names the size and the limit. This limit MUST hold for each script tool, also for a tool that a host adds. A result that JSON cannot carry MUST be a failed call too.

#### Scenario: A lookup result over the limit

- **GIVEN** a host script tool that returns 40 MiB of JSON
- **WHEN** a script calls it
- **THEN** the call throws an Error that names 32 MiB, and the VM receives nothing of the result

### Requirement: The host gives the memory of its heavy workers

A host MUST be able to give the memory in MiB that the heavy workers of its process hold together, as `hostWorkerMemoryMib` of `assembleCoreRuntime`. The harness MUST fit its slots in that memory: a decode slot holds 512 MiB, one decode slot holds 768 MiB in place of 512 MiB because a drawing can run in it, and a script slot holds 624 MiB, the sum of the limits of a script worker. Two fifths of the slots, rounded, MUST decode, and the others MUST run scripts. Each kind MUST get at least one slot, also when the memory holds fewer than two slots. With no memory, the harness MUST keep two decode slots and three script slots (3152 MiB). A memory that is not a number of MiB from 1 to 1,048,576 MUST fail the boot. The harness MUST log the slots and their memory at boot, and it MUST warn when the slots hold more than the host gave. A decode worker can pass its slot by the memory that it allocates in one sample of its memory thread before it ends, and a script worker can pass its slot by the buffers that its channel and its two isolates hold for one message (measured at 675 MiB peak for one 62 MiB UTF-16 nested result plus 160 MiB in the VM, and up to about 1050 MiB under repeated 62 MiB results in a Node probe, +51 to +425 MiB over the 624 MiB slot), thus the host MUST keep those margins for each slot in the memory of its container.

#### Scenario: A small host

- **WHEN** a host gives 1392 MiB
- **THEN** the process runs one decode worker and one script worker at the same time

#### Scenario: A large host

- **WHEN** a host gives 4000 MiB
- **THEN** the process runs two decode workers and four script workers at the same time

#### Scenario: Less than the smallest budget

- **WHEN** a host gives 100 MiB
- **THEN** the process runs one decode worker and one script worker, and the boot log warns that the slots hold 1392 MiB

### Requirement: A drawing runs alone in a worker with a limit of its own

A drawing is a task that makes a picture: the PNG of an SVG, the picture of a chart option, and the card of a view. The process MUST run one drawing at a time, and each other drawing MUST wait. A drawing MUST hold a decode slot while it runs. A drawing that waits for another drawing MUST hold no decode slot, and it MUST load no file. A cancel MUST take a drawing that waits out of the queue. The files of a view load while the drawing holds its slot. When they do not arrive in 30 s, or when the call is cancelled, the drawing MUST fail, and the next drawing MUST run when a decode slot is free. The decode slot of the drawing MUST stay held until its read of the files ends, thus the process holds the bytes of at most its decode slots. The worker of a drawing MUST be a new decode worker with a memory limit of 768 MiB, and it MUST end after its answer. When a drawing starts, one idle decode worker MUST exit before the worker of the drawing starts, thus the slot of the drawing holds one worker. The limit of each other decode MUST stay at 512 MiB.

#### Scenario: Two drawings at one time

- **GIVEN** a process with two decode slots, and a drawing that runs
- **WHEN** a second drawing starts
- **THEN** the second drawing loads no file until the first one ends
- **AND** a decode of a table runs beside the first drawing

#### Scenario: A cancel while a drawing waits

- **GIVEN** a drawing that waits for another drawing
- **WHEN** its call is cancelled
- **THEN** it fails as `aborted`, and it loads no file

#### Scenario: Files that do not arrive

- **GIVEN** a view whose file the host does not give
- **WHEN** 30 s pass, or the call is cancelled
- **THEN** the drawing fails with the reason, and the next drawing gives its picture in another decode slot
- **AND** the decode slot of the first drawing is free when its read of the files ends

#### Scenario: A drawing past the memory of a decode

- **WHEN** a drawing needs more than 512 MiB and less than 768 MiB
- **THEN** it gives its picture

#### Scenario: A drawing past its memory

- **WHEN** a drawing needs more than 768 MiB
- **THEN** it fails with the kind `out_of_memory`, and the next drawing gives its picture

#### Scenario: A decode past the memory of a decode

- **WHEN** a decode that is no drawing needs more than 512 MiB and less than 768 MiB
- **THEN** it fails with the kind `out_of_memory`

#### Scenario: A drawing after a small read

- **GIVEN** a process with one decode slot, whose idle decode worker waits
- **WHEN** a drawing runs
- **THEN** no idle decode worker stays, and no decode gets the worker of the drawing

### Requirement: A decode worker has a wall-clock deadline

Each decode task MUST have a wall-clock deadline. A task that does not answer before its deadline MUST end its decode worker, and its caller MUST get a failure with the kind `timed_out`. The decode slot MUST be free again after the decode worker exits, and the host process MUST continue. The deadline bounds the time of a decode, and the memory limit does not.

#### Scenario: A decode past its deadline

- **GIVEN** a decode task that does not answer before its deadline
- **WHEN** the deadline passes
- **THEN** the decode worker ends, and the caller gets the failure `timed_out`
- **AND** the decode slot is free, and the next decode runs

### Requirement: A Parquet decode in the host refuses metadata that declares more list elements than its bytes

Before the reader parses a Parquet file in the host, the decode MUST count the elements of each list that the Thrift metadata of the file declares. If the elements of all the lists are more than the bytes from the start of the metadata to the end of the file, the decode MUST give `unparsable`, and the reader MUST NOT parse the file. The reader makes one value for each declared element. Past the bytes, the allocation can pass the memory limit of a decode worker.

#### Scenario: A footer that declares a billion structs

- **GIVEN** a Parquet file whose metadata declares a list of 1,000,000,000 structs in a few bytes
- **WHEN** the host decodes the file as a table
- **THEN** the decode gives `unparsable`
- **AND** the host process continues, and the next decode runs

#### Scenario: The largest footer that the check admits

- **GIVEN** a Parquet file at the table cap of `read_table` whose metadata declares one empty struct for each byte
- **WHEN** a Node host decodes the file as a table
- **THEN** the decode fails as `out_of_memory`, and only its decode worker ends
- **AND** the host process continues, and the next decode runs

### Requirement: A decode of file content runs in a decode worker with a memory limit

The harness MUST decode untrusted file content in a decode worker, a child process of the host, never in the host process: a table, the list and the entries of a compressed file, the text of a PDF, a gzip start, and a DOCX or XLSX readout. A memory limit MUST bound the resident memory of the decode worker. A decode past it MUST end only its decode worker, its caller MUST get `out_of_memory`, and the host MUST continue.

#### Scenario: A table decode past the memory limit

- **GIVEN** a parquet table whose decode needs more memory than a decode slot holds
- **WHEN** the harness decodes the table
- **THEN** the decode fails with the kind `out_of_memory`
- **AND** the host process continues, and the next decode gives its answer

#### Scenario: A PDF decode past the memory limit

- **GIVEN** a PDF whose page content decompresses past the memory of a decode slot
- **WHEN** the harness reads the text of the page
- **THEN** the read fails with the kind `out_of_memory`, and the host process continues

#### Scenario: A gzip start past the memory limit

- **GIVEN** a gzip start that decompresses past the memory of a decode slot
- **WHEN** the harness decompresses the start with no smaller cap
- **THEN** the decode fails with the kind `out_of_memory`, and the host process continues

#### Scenario: A read past the memory limit under a script

- **GIVEN** a PDF whose decode needs more memory than a decode slot holds
- **WHEN** a script reads the PDF
- **THEN** the read fails with an error that names the memory limit
- **AND** the next call of the script runs

### Requirement: A new decode uses the decode workers

A new tool that decodes file content MUST use the same decode workers. The memory limit MUST cover the V8 heap and the typed arrays, under Node and under Bun.

#### Scenario: Typed arrays past the limit

- **GIVEN** a decode that holds its data in typed arrays past the memory of a decode slot
- **WHEN** the decode runs under Node or under Bun
- **THEN** it fails with the kind `out_of_memory`, and the host process continues

### Requirement: A decode worker serves the next task of its slot

A decode worker MUST stay after a task that gave an answer, and it MUST serve the next task of its slot, thus a small read starts no process. A decode worker whose resident memory grew by more than 64 MiB since its start MUST end after its answer. A task that fails MUST end its decode worker, and the next task MUST start a new one. A decode worker with no task MUST NOT keep the host process alive.

#### Scenario: Two small reads

- **WHEN** a host decodes two small tables, one after the other
- **THEN** the second decode runs in the decode worker of the first

#### Scenario: A read after a failed decode

- **GIVEN** a decode that failed with `out_of_memory`
- **WHEN** the next table decodes
- **THEN** it runs in a new decode worker, and it gives its rows

#### Scenario: A read after large reads

- **GIVEN** a table whose decode fits the memory of a new decode worker
- **WHEN** the host decodes it four times, one after the other
- **THEN** each decode gives its rows, because a decode worker that grew does not serve again

### Requirement: A decode worker gets the bytes and nothing of the host

The host MUST give a decode worker the bytes of its task as a copy through the channel of the process. A decode worker MUST start with no environment variable of the host, in the directory of its entry and not in the directory of the host, and it MUST load no `.env` file. The copy of an entry that a Bun executable embeds MUST be in a directory that only the user of the host can write. The decode worker runs as the user of the host, thus it bounds memory and not access.

#### Scenario: The environment of a decode worker

- **GIVEN** a host process with an API key in its environment
- **WHEN** a decode worker starts
- **THEN** the environment of the decode worker holds no variable of the host

#### Scenario: A Bun configuration in the directory of the host

- **GIVEN** a host whose directory holds a `bunfig.toml` with a preload, and a `.env`
- **WHEN** a decode worker starts under Bun
- **THEN** the preload does not run

### Requirement: A decode worker sends a measured reply

A decode worker MUST send each reply serialized, and a table answer MUST carry its rows as cells under its columns, thus each column name goes one time. A decode worker MUST refuse an answer of more than 32 MiB, and its task MUST fail as `answer_too_large`.

#### Scenario: An answer past the limit

- **GIVEN** a decode whose answer holds more than 32 MiB
- **WHEN** the harness runs the decode
- **THEN** the decode fails with the kind `answer_too_large`, and the host receives no answer

#### Scenario: A legal table answer at the cap of read_table

- **GIVEN** a CSV of at most 16 MiB with 5 columns of 60-character names and 100,000 rows
- **WHEN** a Node host decodes it with the cell budget of `read_table`
- **THEN** the decode gives the 100,000 rows

### Requirement: The host reads each message of a decode worker as untrusted

The host MUST measure a message of a decode worker before it reads it, and it MUST parse the message as a reply. A message of more than 32 MiB, a message that is no reply, a table answer that is not packed, a table answer with more cells than the budget of its task, and a message while no task runs MUST end the decode worker, and a task MUST fail as `crashed`. A row with no column MUST count as one cell. The bound holds for a decode worker that runs as written: the channel reads a whole message before the host measures it.

#### Scenario: A table answer past the budget of its task

- **GIVEN** a table task with a budget of 2 cells
- **WHEN** its reply carries 3 cells
- **THEN** the host reads no answer from it

### Requirement: A decode worker ends with its host

A decode worker MUST end when its host process ends, also while a decode blocks it.

#### Scenario: A host that stops during a decode

- **GIVEN** a decode worker in a long decode
- **WHEN** the kernel ends the host process
- **THEN** the decode worker ends within a sample of its memory thread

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
