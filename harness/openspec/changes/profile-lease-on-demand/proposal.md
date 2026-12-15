# Proposal

## Why

Each data profile leases a sandbox of 2 CPUs and 4 GB before its header readouts and its agent, but most profiles never use it: the scan, the set detection, and the prefix readouts already run in the host (issue #1041). The lease costs a container start, the longest wait of a profile, for inputs that the host can read.

## What Changes

- The body acquires the lease of the profile only when a readout target is a Parquet file, an HDF5-family container (HDF5, h5ad, loom), or a PDF. A profile of text, table, VCF, BAM header, DOCX, and XLSX inputs runs with no lease.
- The profiler starts with no sandbox when the body acquired none. It works with the host tools (the read tools and `run_script`), and it acquires a sandbox with `acquire_sandbox` only for what the host cannot read or for a shell command. Its seed says whether a sandbox is held, and its prompt stops the push to `head` and Python.
- The DOCX header readout moves from the Python decoder in the sandbox to a decode worker in the host, and an XLSX readout is new there. Both read a bounded zip. The Python decoder keeps Parquet, the HDF5 family, and PDF, and its DOCX reader is deleted. The parsers of those three allocate memory that the heap limit of a worker does not bound, thus they stay in the sandbox.
- Each decode worker gets a wall-clock deadline. A task past it ends its worker, and its caller gets the failure `timed_out`.
- The zip reads of the host refuse an index with more entries than its bytes hold, an entry that understates its size, and a second copy of an entry name.
- **BREAKING** (internal contract): the requirement "The profiler sandbox has a fixed size" changes. The size stays fixed, but the body acquires it only on demand, and the agent can run with no lease.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-profile-init`: the lease of the profile is acquired on demand, not before each readout and agent run.
- `input-scan-manifest`: DOCX and XLSX decode in a bounded host worker. Parquet, the HDF5 family, and PDF decode in the sandbox.
- `host-memory-bounds`: a decode worker has a wall-clock deadline.
- `data-profile-observation`: the body emits `sandbox-init` only when it acquires a sandbox.

## Impact

- `harness/src/tasks/data-profile.ts`: the conditional acquire behind `DBOS.patch`, and the seed.
- `harness/src/input-scan/enrich.ts`, a new host container readout, `decoder/container_readout.py`: the split of the readouts.
- `harness/src/lib/host-workers.ts`, `harness/src/workspace/decode-tasks.ts`, `harness/src/tools/script/archive.ts`, `harness/src/tools/script/file-tools.ts`: the deadline, the new task, and the bounds of a zip read.
- `harness/src/workspace/filesystem.ts`: `readBytes` refuses a file that is no regular file after the open, and the open does not wait on a FIFO.
- `harness/src/prompts/sandbox/data-profiler.ts`, `harness/src/tools/workspace/scan-inputs.ts`: the text of the prompt and of the tool.
- No new dependency: `fflate` is a dependency already.
