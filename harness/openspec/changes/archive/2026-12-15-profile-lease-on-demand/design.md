# Design

## Context

See proposal.md for the motivation. The facts that shape the approach:

- The profiler is a sandbox agent. Each sandbox agent already holds `acquire_sandbox` and `release_sandbox` (`agents/sandbox/shared.ts`). `execute_command` on a lease with no grant already gives "No sandbox is held. Call acquire_sandbox …" (`tools/workspace/run-exec.ts`). Thus the agent can start with no sandbox, and no new tool is necessary.
- `readHeaders` (`input-scan/enrich.ts`) split the targets: prefix formats read in the host, and `parquet`, `hdf5`, `h5ad`, `loom`, `pdf`, and `docx` went to `decoder/container_readout.py` in the sandbox.
- The decode workers (`lib/host-workers.ts`) have a V8 heap limit, and only an abort signal ended them. Bun does not enforce the heap limit. Under Node, the heap limit does not bound a typed array either: a worker with an old-generation limit of 64 MiB allocated 1024 MiB of `Uint8Array` and exited 0. Thus a host parse is safe only when its typed arrays are bounded by its input.
- `fflate` is a dependency already.
- fflate `unzipSync` allocates the output of an entry at the size that the index declares, and it does not grow that buffer. But it inflates the whole compressed stream of the entry, it decompresses each copy of a name, and its index reader runs once for each declared entry, also over bytes that hold no entry.
- The PDF parser decompresses a stream into a typed array that grows with no cap.
- The workflow body replays its DBOS operations. A change of the operations before a wait goes behind `DBOS.patch` (harness `CLAUDE.md`).

## Goals / Non-Goals

**Goals:**

- A profile with no HDF5-family or PDF readout target makes no lease.
- Each container readout in the host runs in a decode worker over a bounded read, with a short deadline, and holds at most one decode slot. The prefix readouts stay as they are: a pure parse of at most 256 KiB.

**Non-Goals:**

- No readout for RDS, RData, or CRAM. None exists today. The agent acquires a sandbox and reads them when it needs to.
- No HDF5 or PDF parser in the profile readout of the host. Their readout stays in the sandbox.
- No new Parquet parser: the profile readout of Parquet uses the table decode of `read_table`, under its 16 MiB cap.
- No process-level memory limit for the decode workers. The gap in the typed-array bound is older than this change, and it goes to an issue.
- No change to the profile key, the triggers, or the UI.
- No change to the size of the lease.

## Decisions

### D1. The body decides the lease from the readout targets

The body computes the readout targets before any lease. It acquires `DATA_PROFILE_RESOURCES` only when an unwrapped target is HDF5, h5ad, loom, or PDF (`decodesInSandbox`). The binding of the lease does not change: the lease key is the workflow id, thus an `acquire_sandbox` of the agent and the acquire of the body use one lease, and the `finally` release ends both.

Alternative: a lazy lease that acquires on the first exec. It hides a container start inside an unrelated call, and it needs a size policy in the exec path. The explicit decision in the body is one condition and testable.

### D2. `DBOS.patch` guards the change of the body

The patch `profile-lease-on-demand` sits where the paths split, before `sandbox-init`. A workflow that started before the upgrade replays its upfront acquire, and it routes its readouts as its first run did (`decodedInSandboxFirst`): DOCX goes to the same `sandbox.exec` step as Parquet, PDF, and the HDF5 family. A new workflow takes the new path. A body outside a workflow takes the new path, the same as the patch `profile-items`.

### D3. One decode task for the container readouts in the host

A new decode task `container-readout` takes the bytes and the format, and it gives the readout fields or a reason. Its parsers are in one new module of `input-scan/`:

| Format | Bytes that the host reads | Fields |
| --- | --- | --- |
| `docx` | The whole file, up to 32 MiB | the part count, the pages and the words of `docProps/app.xml` |
| `excel` | The whole file, up to 32 MiB | the sheet count, the sheet names of `xl/workbook.xml` |

The cap of 32 MiB is the cap of the Python decoder for a document. A stat refuses a larger document before the read. A zip entry that a readout opens (`docProps/app.xml`, `xl/workbook.xml`) has a cap of 1 MiB on its declared size. A legacy `.xls` and a wrapped container give a reason.

Each read happens inside its decode slot, and the container readouts of one call run one at a time, thus one profile holds at most one slot. Each readout has a deadline of 5 s, and the readouts of one call share a budget of 30 s, because the slots serve each tenant of the process. A target after the budget gets the reason `readout budget spent`.

`WorkspaceFilesystem.readBytes` checks the open file again, and the open uses `O_NONBLOCK`, thus a FIFO does not hold a read.

### D4. The Python decoder keeps the HDF5 family and PDF

`container_readout.py` loses its Parquet and DOCX readers and their tests, and it reads a PDF by its magic too. The sandbox set of `enrich.ts` becomes `hdf5`, `h5ad`, `loom`, `pdf`. A Parquet target reads on the table task of `read_table` with no row (`limit: 0`): the metadata gives the columns and the row count, and no page decodes. With a bound lease that has no grant, the exec gives `no_lease`, and the readout carries the text of `NO_SANDBOX_ERROR`, which tells the agent to acquire a sandbox. With no lease wired, the sandbox readouts do not run.

### D5. The deadline of a decode worker

`runInWorker` waits on `AbortSignal.timeout` of the task deadline. The default is 60 s, and an option of the task can change it. At the deadline, the worker ends, and the caller gets `{ kind: "timed_out" }`. The task resolves after the worker exits, thus the slot is free only when the worker is gone.

60 s is a judgment, not a measurement: the slowest host decode today is a PDF text read of at most 64 MiB, and a hang is the case that the deadline stops.

### D6. The zip reads

- The index reader stops past 100,000 entries, or when the declared entries need more bytes than the zip holds (46 bytes for each record). A zip64 index can declare 2^32 entries, and each entry of a list goes to the main thread.
- An entry whose compressed size passes twice its declared size plus 1 KiB lies about its size, and the read refuses it before the inflate. The bound is looser than the bound of zlib, because another encoder can pass that one a little on incompressible data.
- Only the first copy of an entry name decompresses, and only under the cap.

### D7. The agent text

The seed says that no sandbox is held, with the fixed size to acquire, or it gives the size of the held sandbox (the resources section of today). `renderSandbox` of the step briefing gives the text. The system prompt of the profiler tells the agent to use the host tools first: `read_file`, `grep`, `list_files`, `scan_inputs`, and the read tools of `run_script`. It tells the agent to acquire a sandbox for what these cannot read, PDFs included, or for a shell command. The description of `scan_inputs` says which readouts need a sandbox. The system prompt stays a function of the agent type.

## Risks / Trade-offs

- [The host parses a zip of untrusted bytes in a long-lived multi-tenant process.] → Each parse runs in a decode worker with a deadline, over a bounded read. The typed arrays of the parse are bounded by the read: the zip output of an entry by its declared size, under the cap of 1 MiB.
- [The host reads the Parquet metadata of a profile input in a long-lived multi-tenant process.] → The read uses the table decode of `read_table`, under its 16 MiB cap, with no row. The decode refuses metadata that declares more list elements than its bytes before the reader parses it. The memory of an admitted decode stays bounded only by the heap limit of its worker. Bun does not enforce that limit, thus under Bun a footer that the check admits can take some GB. A process-level limit for the decode (inflexa#1045) closes this. The header readouts run in the body: a recovery that comes after a stop in the readouts does not read a Parquet file in the host again, and its reason tells the agent to acquire a sandbox. A step records the result of the readouts, thus a recovery after them gives the agent the same seed.
- [A profile with an HDF5 or PDF input still waits for a container.] → That is the same as today. A process-level limit for the decode workers can move them to the host later.
- [The agent can acquire a sandbox of a size that it chooses.] → The profiler held `acquire_sandbox` before this change too. `acquire_sandbox` clamps the size to the limits of the client, the same as for a step. The seed names the fixed size of a profile.
- [An old workflow in flight replays the old path.] → `DBOS.patch` and the routing of its first run keep its steps in place. The old path stays until no unpatched profile workflow can exist.

## Migration Plan

No data migration. The change ships with the harness version. A workflow that is in flight at the upgrade replays the upfront acquire and the sandbox readouts of its first run through the unpatched path.
