# Tasks

## 1. The bounds of a decode worker

- [x] 1.1 Give `runInWorker` a wall-clock deadline (default 60 s, an option of the task) and the failure `timed_out`, and name the time limit in the error of the script read tools. Verify with a test in `lib/test/` that a task past a short deadline gives `timed_out` and frees its slot.
- [x] 1.2 Cap the entry count of `zipIndex`. Verify with a test that a zip whose index declares more entries than the cap gives a refusal, and a test that an entry whose index lies about its size decompresses to at most the declared size.

## 2. The container readouts in the host

- [x] 2.1 Make `WorkspaceFilesystem.readBytes` refuse a file that is no regular file after the open, and open with `O_NONBLOCK`. Verify with a test that a FIFO gives `not_found` and does not wait.
- [x] 2.2 Add the `container-readout` decode task and its module of parsers for `docx` and `excel`. Verify with tests over real bytes: a DOCX, an XLSX, a zip bomb in a DOCX (an entry over the 1 MiB entry cap, and an entry whose index understates its size), and a file that is not a zip.
- [x] 2.3 Route Parquet (on the table task of `read_table`), DOCX, and XLSX in `readHeaders` to the host inside one decode slot and one time budget, and shrink the sandbox set to `hdf5`, `h5ad`, `loom`, `pdf`. Verify with `input-scan/test/enrich.test.ts`: a DOCX target reads with no lease, and an HDF5 target with a lease that has no grant carries the reason that names `acquire_sandbox`.
- [x] 2.4 Delete the Parquet and DOCX readers of `decoder/container_readout.py` and their Python tests. Verify with `bun run lint:python` and the Python tests of the decoder.

## 3. The lease on demand

- [x] 3.1 Acquire the lease in `runDataProfileBody` only when a readout target is an HDF5-family container or a PDF, behind `DBOS.patch("profile-lease-on-demand")`, and emit `sandbox-init` only then. Verify with body tests: a tree of CSV, text, VCF, BAM header, and Parquet inputs acquires no lease and emits no `Starting sandbox`, and a tree with a malformed h5ad acquires one lease of the fixed size and sends the h5ad to the sandbox decoder. Verify also that an agent of a profile with no lease acquires a sandbox, runs a command on it, and that the body releases the lease when the profile then fails.
- [x] 3.2 Make the seed say whether a sandbox is held. Verify with a body test of the first message for each case.
- [x] 3.3 Move the body tests that need a refused or a cancelled acquire to a tree with an HDF5 input. Verify with `bun test src/tasks/test/`.

## 4. The agent text

- [x] 4.1 Change the system prompt of the profiler and the description of `scan_inputs`: the host tools first, and a sandbox through `acquire_sandbox` for what they cannot read or for a shell command. Verify with the prompt and the tool tests, and with a targeted eval case of a profile of host-readable inputs if the eval harness covers the profiler.

## 5. Integration

- [x] 5.1 Run `tsc -p tsconfig.build.json`, `bun run lint`, `bun run format:check`, and the tests of the changed packages through `bell-labs permit`. Verify that each one passes.

## Workflow follow-up

- Sync the delta specs and archive the change after the review.
